/**
 * Ingest runs. The app starts a run here, GitHub Actions does the work and reports back.
 *
 * POST /ingest/dispatch  Start a run.
 * POST /ingest/token     The Hugging Face token for the runner, once per run (same authorisation).
 * POST /ingest/update    Progress from the runner (authorised by that run's own token).
 * POST /ingest/cancel    Stop a run, here and on GitHub.
 * GET  /ingest/status    One run with its songs (?run_id=, or the newest).
 * GET  /ingest/history   Recent runs, and how many GitHub minutes this month has used.
 *
 * GitHub minutes can cost money, so every run has a limit on time and songs, and there are limits per
 * day and month (see wrangler.toml). Nothing here starts a run by itself: only a tap in the app does.
 */
import { HttpError, bearerToken, jsonResponse, readJson, sha256Hex, str, timingSafeStringEqual } from "../common.js";
import { bucketOf } from "./files.js";
import { purgedSongs } from "./library.js";
import { addItems, createPlaylist } from "./playlists.js";
import { extractYouTubeId, parseTargetsList } from "../youtube.js";

const MINUTE = 60 * 1000;
const MAX_WAIT_MS = 4 * 60 * MINUTE; // for GitHub to start a run
const STOP_MINUTES = 15; // what a run may take beyond its limit, for starting and stopping
const MAX_ACTIVE = 2; // one runs and one waits. GitHub would silently drop a third.
const MIN_RUN_MINUTES = 5;
const MAX_LINKS = 500;
const QUIET_MS = MINUTE; // ask GitHub only when the runner has said nothing for this long
const ACTIVE = "status IN ('queued', 'in_progress')";
const UNFINISHED = "status IN ('pending', 'downloading')";
const RUNNER_META = ["warp_active", "warp_renews", "uploaded_media", "pre_skipped_archive", "report_path"];
const ITEM_RESULTS = new Set(["succeeded", "failed", "skipped_archive", "skipped_filter", "skipped_unavailable"]);

function parseMeta(raw) {
  try {
    return JSON.parse(raw || "{}") || {};
  } catch (_) {
    return {};
  }
}

const isActive = (run) => run.status === "queued" || run.status === "in_progress";

const setting = (env, name, fallback) => (Number(env[name]) > 0 ? Number(env[name]) : fallback);
const minutesOf = (meta) => meta.max_minutes || 330; // runs from before there was a limit

/** When a run must be over. Until then its token works. */
function deadlineOf(run, meta) {
  return run.started_at ? run.started_at + (minutesOf(meta) + STOP_MINUTES) * MINUTE : run.created_at + MAX_WAIT_MS;
}

/** GitHub minutes of this calendar month. Runs that are not over yet count in full. */
async function usageOf(env, now = Date.now()) {
  const today = new Date(now);
  const monthStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
  const { results } = await env.DB.prepare("SELECT * FROM ingest_runs WHERE created_at >= ?").bind(monthStart).all();
  let used = 0;
  for (const run of results) {
    const most = minutesOf(parseMeta(run.meta_json)) + STOP_MINUTES;
    if (isActive(run)) used += most;
    else used += run.started_at ? Math.min(most, Math.ceil((run.ended_at - run.started_at) / MINUTE) + 1) : 1;
  }
  return {
    minutes_used: used, minutes_limit: setting(env, "MONTHLY_MINUTES", 1500),
    runs_today: results.filter((run) => run.created_at > now - 24 * 60 * MINUTE).length, runs_limit: setting(env, "DAILY_RUNS", 20)
  };
}

/** The minutes a new run may take, or a refusal the user can read. */
async function allowance(env) {
  const usage = await usageOf(env);
  if (usage.runs_today >= usage.runs_limit) {
    throw new HttpError(429, `${usage.runs_limit} downloads were started in the last 24 hours. That is the limit. Try again later.`);
  }
  const left = usage.minutes_limit - usage.minutes_used - STOP_MINUTES;
  if (left < MIN_RUN_MINUTES) {
    throw new HttpError(429, `This month's limit of ${usage.minutes_limit} GitHub minutes is used up. It starts again on the 1st.`);
  }
  return Math.min(setting(env, "RUN_MINUTES", 90), left);
}

function toPublicRun(run, env) {
  const { meta_json, request_id: _request, ...rest } = run;
  const { callback_token_hash: _secret, targets_hash: _targets, ...meta } = parseMeta(meta_json);
  const github_url = /^\d+$/.test(run.github_run_id || "") ? `https://github.com/${repoOf(env)}/actions/runs/${run.github_run_id}` : "";
  return { ...rest, meta, github_url };
}

/** Songs the run did not get to are marked as such, so the app can offer to download them later. */
function finishRun(db, runId, { status, detail, now }) {
  return [
    db.prepare(`
      UPDATE ingest_items SET status = 'not_started', error = COALESCE(NULLIF(error, ''), ?), ended_at = ?, updated_at = ?
      WHERE run_id = ? AND ${UNFINISHED} AND EXISTS (SELECT 1 FROM ingest_runs WHERE id = ? AND ${ACTIVE})
    `).bind(detail, now, now, runId, runId),
    db.prepare(`
      UPDATE ingest_runs SET status = ?1, phase = ?2, phase_detail = ?3, ended_at = ?4, updated_at = ?5,
        succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?6 AND status = 'succeeded'),
        failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?6 AND status = 'failed')
      WHERE id = ?6 AND ${ACTIVE}
    `).bind(status, status, detail, now, now, runId)
  ];
}

// --- GitHub -------------------------------------------------------------------------------------

const repoOf = (env) => `${env.GH_OWNER || "mnswamedia"}/${env.GH_REPO || "trove"}`;

function github(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${repoOf(env)}/actions/${path}`, {
    ...init,
    headers: {
      "Authorization": `Bearer ${env.GH_TOKEN || env.GITHUB_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Trove-Worker"
    }
  });
}

/** The workflow puts the job ID in its run name, so the match is exact. */
async function findGitHubRun(env, run) {
  if (run.github_run_id) {
    const res = await github(env, `runs/${run.github_run_id}`);
    return res.ok ? res.json() : null;
  }
  const since = new Date(run.created_at - MINUTE).toISOString();
  const res = await github(env, `workflows/ingest.yml/runs?per_page=50&created=${encodeURIComponent(`>=${since}`)}`);
  if (!res.ok) return null;
  return (await res.json()).workflow_runs?.find((r) => r.display_title?.includes(run.id)) || null;
}

/** Starting twice is harmless: the Worker gives the Hugging Face token to the first job only. */
async function startGitHubRun(env, inputs) {
  let error = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const res = await github(env, "workflows/ingest.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main", inputs }) });
      if (res.ok) return "";
      error = `GitHub refused the request (${res.status}): ${(await res.json().catch(() => ({}))).message || ""}`;
      if (res.status < 500) return error;
    } catch (_) {
      error = "GitHub could not be reached";
    }
  }
  return error;
}

/**
 * Ends a run here and on GitHub. Closing it here is enough on its own: the runner stops as soon as it
 * reports and is told that its run is closed, and a run that has not started yet gets no token.
 */
async function stopRun(env, run, { status, detail }) {
  await env.DB.batch(finishRun(env.DB, run.id, { status, detail, now: Date.now() }));
  if (!(env.GH_TOKEN || env.GITHUB_TOKEN)) return;
  const gh = await findGitHubRun(env, run).catch(() => null);
  if (gh && gh.status !== "completed") await github(env, `runs/${gh.id}/cancel`, { method: "POST" }).catch(() => {});
}

/** Called every 15 minutes, so a stuck run ends even when nobody has the app open. */
export async function checkActiveRuns(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE ${ACTIVE}`).all();
  for (const run of results) await checkQuietRun(env, run);
}

/** For runs that went quiet: find out from GitHub whether they are waiting, cancelled or finished. */
async function checkQuietRun(env, run) {
  const now = Date.now();
  const meta = parseMeta(run.meta_json);
  if (!isActive(run)) return run;
  if (now > deadlineOf(run, meta)) {
    await stopRun(env, run, {
      status: "failed", detail: run.started_at ? "The run went past its time limit and was stopped" : "GitHub did not start the run in time"
    });
  } else {
    const lastNews = Math.max(meta.last_telemetry_at || 0, meta.last_gh_check_at || 0);
    if (!(env.GH_TOKEN || env.GITHUB_TOKEN) || now - lastNews < (run.status === "queued" ? 15000 : QUIET_MS)) return run;
    const gh = await findGitHubRun(env, run).catch(() => null);
    const statements = [
      env.DB.prepare(`
        UPDATE ingest_runs SET meta_json = json_set(meta_json, '$.last_gh_check_at', ?), github_run_id = ? WHERE id = ?
      `).bind(now, gh ? String(gh.id) : run.github_run_id || "", run.id)
    ];
    if (gh?.status === "completed") {
      // A run says so itself when it is done. If only that message got lost, its songs were still reported.
      const done = await env.DB.prepare(`SELECT 1 FROM ingest_items WHERE run_id = ? AND status NOT IN ('pending', 'downloading') LIMIT 1`).bind(run.id).first();
      const ok = gh.conclusion === "success";
      statements.push(...finishRun(env.DB, run.id, {
        status: ok && done ? "completed" : "failed", detail: ok ? "The job on GitHub ended without a report" : `GitHub run ended: ${gh.conclusion || "unknown"}`, now
      }));
    }
    await env.DB.batch(statements);
  }
  return env.DB.prepare("SELECT * FROM ingest_runs WHERE id = ?").bind(run.id).first();
}

// --- Routes -------------------------------------------------------------------------------------

async function dispatch(request, env, url) {
  const db = env.DB;
  const body = await readJson(request);
  const targets = parseTargetsList(body.targets);
  const format = body.format === "mp4" ? "mp4" : "m4a";
  const requestId = str(body.request_id, 100) || crypto.randomUUID();
  const playlistId = str(body.target_playlist_id, 100);
  const backfill = body.backfill === true; // rebuild the manifest from the files instead of downloading
  if (!targets.length && !backfill) throw new HttpError(400, "No valid links were given.");
  if (targets.length > MAX_LINKS) throw new HttpError(400, `One download can have ${MAX_LINKS} links at most.`);
  if (!(env.GH_TOKEN || env.GITHUB_TOKEN)) throw new HttpError(503, "The GH_TOKEN secret is not set on the Worker.");
  if (!env.HF_TOKEN) throw new HttpError(503, "The HF_TOKEN secret is not set on the Worker.");

  const duplicate = (run) => jsonResponse({ success: true, duplicate: true, run_id: run.id, total_tracks: run.total_tracks });
  const byRequest = () => db.prepare("SELECT * FROM ingest_runs WHERE request_id = ?").bind(requestId).first();
  const known = await byRequest(); // a double tap, or a retry after a lost answer
  if (known) return duplicate(known);
  await checkActiveRuns(env);
  const targetsHash = await sha256Hex(JSON.stringify([targets.toSorted(), format, playlistId, backfill]));
  const { results: active } = await db.prepare(`SELECT * FROM ingest_runs WHERE ${ACTIVE}`).all();
  const same = active.find((run) => parseMeta(run.meta_json).targets_hash === targetsHash);
  if (same) return duplicate(same);
  if (active.length >= MAX_ACTIVE) throw new HttpError(409, "One download is running and one is waiting. Wait for one to finish, or stop one in Activity.");
  const maxMinutes = await allowance(env);

  const now = Date.now();
  const runId = `run_${now}_${crypto.randomUUID().slice(0, 8)}`;
  const callbackToken = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const meta = { last_telemetry_at: now, callback_token_hash: await sha256Hex(callbackToken), targets_hash: targetsHash, max_minutes: maxMinutes };
  const statements = [];
  if (playlistId) {
    meta.target_playlist_id = playlistId;
    meta.target_playlist_name = str(body.target_playlist_name, 200) || "Playlist";
    statements.push(createPlaylist(db, playlistId, meta.target_playlist_name, now));
  }
  const bucketId = bucketOf(env);
  statements.push(db.prepare(`
    INSERT INTO ingest_runs (id, request_id, github_run_id, status, phase, phase_detail, total_tracks, format, bucket_id,
      meta_json, created_at, updated_at)
    VALUES (?1, ?2, '', 'queued', 'queued', 'Waiting for GitHub Actions', ?3, ?4, ?5, ?6, ?7, ?7)
  `).bind(runId, requestId, targets.length, format, bucketId, JSON.stringify(meta), now));
  targets.forEach((target, i) => {
    const songId = extractYouTubeId(target);
    statements.push(db.prepare(`
      INSERT INTO ingest_items (id, run_id, track_index, url, song_id, title, format, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
    `).bind(`item_${runId}_${i + 1}`, runId, i + 1, target, songId, songId || target, format, now));
  });

  try {
    await db.batch(statements);
  } catch (err) {
    const existing = await byRequest(); // both taps arrived at the same moment
    if (!existing) throw err;
    return duplicate(existing);
  }

  const error = await startGitHubRun(env, {
    targets: targets.join("\n"), backfill: String(backfill), format, bucket_id: bucketId, job_id: runId,
    worker_url: `${url.origin}/ingest/update`, callback_token: callbackToken,
    max_minutes: String(maxMinutes), max_songs: String(setting(env, "RUN_SONGS", 150))
  });
  if (error) {
    await db.batch(finishRun(db, runId, { status: "failed", detail: error, now: Date.now() }));
    throw new HttpError(502, error);
  }
  return jsonResponse({ success: true, run_id: runId, total_tracks: targets.length });
}

/** Replace the submitted links with the songs they turned into. */
function expandItems(db, run, items, now) {
  return [
    db.prepare(`DELETE FROM ingest_items WHERE run_id = ? AND status = 'pending'`).bind(run.id),
    db.prepare(`
      INSERT OR REPLACE INTO ingest_items
        (id, run_id, track_index, url, song_id, title, format, duration_seconds, created_at, updated_at)
      SELECT 'item_' || ?1 || '_' || json_extract(value, '$.track_index'), ?1, json_extract(value, '$.track_index'),
        json_extract(value, '$.url'), json_extract(value, '$.song_id'), json_extract(value, '$.title'), ?2,
        COALESCE(json_extract(value, '$.duration_seconds'), 0), ?3, ?3
      FROM json_each(?4)
    `).bind(run.id, run.format, now, JSON.stringify(items))
  ];
}

/** The run a request from the runner belongs to, if its token is right and the run is still going. */
async function authorizeRunner(request, env, body) {
  const run = await env.DB.prepare("SELECT * FROM ingest_runs WHERE id = ?").bind(str(body.run_id, 100)).first();
  const meta = parseMeta(run?.meta_json);
  const suppliedHash = await sha256Hex(bearerToken(request));
  const allowed = run && isActive(run) && Date.now() < deadlineOf(run, meta) &&
    (await timingSafeStringEqual(suppliedHash, meta.callback_token_hash || ""));
  if (!allowed) throw new HttpError(401, "Invalid or expired run token.");
  return { run, meta };
}

/** Works once per run. The runner asks at its very start, so a run token that leaks later is useless here. */
export async function handleRunnerToken(request, env) {
  const { run } = await authorizeRunner(request, env, await readJson(request));
  const claimed = await env.DB.prepare(`
    UPDATE ingest_runs SET meta_json = json_set(meta_json, '$.token_sent_at', ?)
    WHERE id = ? AND json_extract(meta_json, '$.token_sent_at') IS NULL RETURNING id
  `).bind(Date.now(), run.id).first();
  if (!claimed) throw new HttpError(403, "This run already received its token.");
  if (!env.HF_TOKEN) throw new HttpError(503, "The HF_TOKEN secret is not set on the Worker.");
  return jsonResponse({ success: true, hf_token: env.HF_TOKEN, purged: await purgedSongs(env.DB) });
}

export async function handleIngestUpdate(request, env) {
  const db = env.DB;
  const body = await readJson(request);
  const { run, meta } = await authorizeRunner(request, env, body);

  const now = Date.now();
  const detail = str(body.phase_detail);
  const patch = { last_telemetry_at: now };
  for (const key of RUNNER_META) if (body[key] !== undefined) patch[key] = body[key];
  const statements = [];

  if (Array.isArray(body.playlist_entries) && body.playlist_entries.length && meta.target_playlist_id) {
    statements.push(addItems(db, meta.target_playlist_id, body.playlist_entries.map(toPlaylistItem)));
    patch.playlist_added_count = (meta.playlist_added_count || 0) + body.playlist_entries.length;
  }

  if (body.event === "tracks_expanded") {
    statements.push(...expandItems(db, run, Array.isArray(body.items) ? body.items : [], now));
  } else if (body.event === "item_started" || body.event === "item_ended") {
    const status = body.event === "item_started" ? "downloading" : ITEM_RESULTS.has(body.status) ? body.status : "failed";
    statements.push(db.prepare(`
      UPDATE ingest_items SET status = ?1, title = COALESCE(NULLIF(?2, ''), title), song_id = COALESCE(NULLIF(?3, ''), song_id),
        size_bytes = MAX(size_bytes, ?4), duration_seconds = MAX(duration_seconds, ?5), error = ?6,
        started_at = COALESCE(started_at, ?7), ended_at = CASE WHEN ?1 = 'downloading' THEN NULL ELSE ?7 END, updated_at = ?7
      WHERE run_id = ?8 AND track_index = ?9
    `).bind(status, str(body.title), str(body.song_id, 40), Number(body.size_bytes) || 0,
      Number(body.duration_seconds) || 0, str(body.error), now, run.id, Number(body.track_index) || 0));
  }

  statements.push(db.prepare(`
    UPDATE ingest_runs SET status = 'in_progress', phase = COALESCE(NULLIF(?1, ''), phase),
      phase_detail = COALESCE(NULLIF(?2, ''), phase_detail), github_run_id = COALESCE(NULLIF(?3, ''), github_run_id),
      total_tracks = COALESCE(?4, total_tracks), skipped_tracks = COALESCE(?5, skipped_tracks),
      succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?6 AND status = 'succeeded'),
      failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?6 AND status = 'failed'),
      meta_json = json_patch(meta_json, ?7), started_at = COALESCE(started_at, ?8), updated_at = ?8
    WHERE id = ?6 AND ${ACTIVE}
  `).bind(str(body.phase, 40), detail, str(body.github_run_id, 40),
    Number.isInteger(body.total_tracks) ? body.total_tracks : null,
    Number.isInteger(body.skipped_tracks) ? body.skipped_tracks : null, run.id, JSON.stringify(patch), now));

  if (body.event === "run_ended" || body.event === "run_failed") {
    const status = body.event === "run_failed" ? "failed" : "completed";
    statements.push(...finishRun(db, run.id, { status, detail: detail || str(body.error) || "Run ended", now }));
  }
  await db.batch(statements);
  return jsonResponse({ success: true });
}

function toPlaylistItem(entry) {
  const path = str(entry?.path || entry?.filename, 1000);
  return {
    path, name: path.split("/").pop(), title: str(entry?.title), artist: str(entry?.artist),
    duration: Number(entry?.duration_seconds) || 0
  };
}

async function status(env, url) {
  const id = url.searchParams.get("run_id");
  let run = id
    ? await env.DB.prepare("SELECT * FROM ingest_runs WHERE id = ?").bind(id).first()
    : await env.DB.prepare(`SELECT * FROM ingest_runs ORDER BY ${ACTIVE} DESC, created_at DESC LIMIT 1`).first();
  if (!run) return jsonResponse({ success: true, run: null, items: [] });
  run = await checkQuietRun(env, run);
  const items = await env.DB.prepare("SELECT * FROM ingest_items WHERE run_id = ? ORDER BY track_index").bind(run.id).all();
  return jsonResponse({ success: true, run: toPublicRun(run, env), items: items.results });
}

export async function handleIngest(request, env, url) {
  const route = `${request.method} ${url.pathname.replace(/\/+$/, "")}`;
  if (route === "POST /ingest/dispatch") return dispatch(request, env, url);
  if (route === "GET /ingest/status") return status(env, url);
  if (route === "GET /ingest/history") {
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 15));
    const runs = await env.DB.prepare("SELECT * FROM ingest_runs ORDER BY created_at DESC LIMIT ?").bind(limit).all();
    return jsonResponse({ success: true, runs: runs.results.map((run) => toPublicRun(run, env)), usage: await usageOf(env) });
  }
  if (route === "POST /ingest/cancel") {
    const runId = str((await readJson(request)).run_id, 100);
    const run = await env.DB.prepare("SELECT * FROM ingest_runs WHERE id = ?").bind(runId).first();
    if (!run) throw new HttpError(404, "This download does not exist.");
    if (isActive(run)) await stopRun(env, run, { status: "cancelled", detail: "Stopped by you" });
    return jsonResponse({ success: true, run_id: runId });
  }
  throw new HttpError(404, "Unknown ingest route.");
}
