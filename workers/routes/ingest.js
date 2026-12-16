/**
 * Route Handler: Ingestion Workflow Dispatcher & Live Sync (/ingest/*)
 * Manages discrete run batches (ingest_runs) and target items (ingest_items) in Cloudflare D1.
 */

import { jsonResponse, sha256Hex, timingSafeStringEqual, extractSuppliedToken } from "../common.js";
import { ensureSchema } from "../db.js";

function normalizeTargetUrl(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return "";
  if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) {
    return `https://www.youtube.com/watch?v=${clean}`;
  }

  let parsedStr = clean;
  if (!/^https?:\/\//i.test(parsedStr)) {
    parsedStr = `https://${parsedStr}`;
  }

  try {
    const u = new URL(parsedStr);
    const hostname = u.hostname.toLowerCase();
    const isYouTube = hostname.includes("youtube.com") || hostname === "youtu.be" || hostname.endsWith(".youtu.be");

    if (isYouTube) {
      const ytHost = hostname.startsWith("music.") ? "music.youtube.com" : "www.youtube.com";
      const rawList = (u.searchParams.get("list") || "").trim();
      const listId = /^[a-zA-Z0-9_-]+$/.test(rawList) ? rawList : "";
      const vid = extractYouTubeId(parsedStr);

      if (listId) {
        if (/^RD/i.test(listId)) {
          let mixVid = vid;
          if (!mixVid) {
            const seedMatch = listId.match(/^(?:RDAMVM|RD)([a-zA-Z0-9_-]{11})$/i);
            if (seedMatch && seedMatch[1]) {
              mixVid = seedMatch[1];
            }
          }
          if (mixVid) {
            return `https://${ytHost}/watch?v=${mixVid}&list=${listId}`;
          }
          const hasPlaynext = u.searchParams.get("playnext") === "1" || /^RD(?:EM|MM|CM|QM|GM|KM)/i.test(listId);
          return `https://${ytHost}/playlist?list=${listId}${hasPlaynext ? "&playnext=1" : ""}`;
        }
        return `https://${ytHost}/playlist?list=${listId}`;
      }
      if (vid) {
        return u.pathname.toLowerCase().includes("/shorts/")
          ? `https://www.youtube.com/shorts/${vid}`
          : `https://www.youtube.com/watch?v=${vid}`;
      }
    }

    for (const p of ["si", "su", "feature", "pp", "igsh", "fbclid", "gclid", "ref", "source"]) {
      u.searchParams.delete(p);
    }
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^utm_/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch (_) {
    return parsedStr;
  }
}

function parseTargetsList(rawText) {
  if (Array.isArray(rawText)) return rawText.map(normalizeTargetUrl).filter(Boolean);
  const tokens = String(rawText || "").split(/[\r\n\t ]+/);
  const targets = [];
  const seen = new Set();

  for (const token of tokens) {
    const clean = token.trim();
    if (!clean || clean.startsWith("#")) continue;

    const target = normalizeTargetUrl(clean);
    if (target && !seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  }
  return targets;
}

function extractYouTubeId(urlOrId) {
  const m = String(urlOrId || "").match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/i);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{11}$/.test(urlOrId)) return urlOrId;
  return "";
}

function safeParseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function mergeMeta(existingRaw, patch) {
  const base = safeParseMeta(existingRaw);
  if (patch && typeof patch === "object") {
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        base[k] = v;
      }
    }
  }
  return JSON.stringify(base);
}

function generateCallbackToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function hydrateRunObj(row) {
  if (!row) return null;
  const meta = safeParseMeta(row.meta_json);
  delete meta.callback_token_hash;
  const { meta_json: _rawMeta, ...rest } = row;
  return {
    ...rest,
    phase: row.phase || row.status || "queued",
    phase_detail: row.phase_detail || "",
    skipped_tracks: Number(row.skipped_tracks || 0),
    meta
  };
}

async function batchExecute(db, statements, chunkSize = 40) {
  for (let i = 0; i < statements.length; i += chunkSize) {
    await db.batch(statements.slice(i, i + chunkSize));
  }
}

const VIDEO_EXTS = new Set(["mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "m4v", "ts"]);

function toPlaylistTrackItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  const cleanPath = String(entry.path || entry.filename || "").replace(/^\/+|\/+$/g, "").trim();
  if (!cleanPath) return null;
  const name = cleanPath.split("/").pop();
  const extMatch = name.match(/\.([a-zA-Z0-9]+)$/);
  const ext = String(entry.format || (extMatch ? extMatch[1] : "")).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const ingestedAtRaw = Number(entry.ingested_at || 0);
  const ingestedAt = ingestedAtRaw > 0
    ? (ingestedAtRaw < 1e11 ? Math.floor(ingestedAtRaw * 1000) : Math.floor(ingestedAtRaw))
    : Date.now();

  return {
    path: cleanPath,
    name,
    parentDir: cleanPath.includes("/") ? cleanPath.split("/").slice(0, -1).join("/") : "",
    isDir: false,
    size: Number(entry.size_bytes ?? entry.size ?? 0) || 0,
    category: isVideo ? "video" : "audio",
    label: isVideo ? "Video" : "Audio",
    ext,
    icon: isVideo ? "video" : "music",
    ingestedAt,
    ingestedAtIso: entry.ingested_at_iso || new Date(ingestedAt).toISOString(),
    artist: String(entry.artist || ""),
    duration: String(entry.duration || ""),
    durationSeconds: Number(entry.duration_seconds || 0) || 0,
    youtubeUrl: String(entry.youtube_url || ""),
    thumbnailUrl: String(entry.thumbnail_url || ""),
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    genre: String(entry.genre || "")
  };
}

async function appendEntriesToTargetPlaylist(db, playlistId, fallbackName, entries) {
  if (!db || !playlistId || !Array.isArray(entries) || entries.length === 0) {
    return { addedCount: 0, totalCount: 0, playlistName: fallbackName || "" };
  }
  if (playlistId === "_queue" || playlistId === "_favorites") {
    return { addedCount: 0, totalCount: 0, playlistName: fallbackName || "" };
  }

  const row = await db.prepare(
    "SELECT id, name, items FROM playlists WHERE id = ?"
  ).bind(playlistId).first();

  let existingItems = [];
  let playlistName = fallbackName || "Imported Playlist";
  if (row) {
    playlistName = row.name || playlistName;
    try {
      const parsed = JSON.parse(row.items || "[]");
      if (Array.isArray(parsed)) existingItems = parsed;
    } catch (_) {}
  }

  const seenPaths = new Set(
    existingItems
      .map(it => String(it?.path || it?.name || "").replace(/^\/+|\/+$/g, "").trim())
      .filter(Boolean)
  );

  let addedCount = 0;
  for (const rawEntry of entries) {
    const track = toPlaylistTrackItem(rawEntry);
    if (!track || seenPaths.has(track.path)) continue;
    seenPaths.add(track.path);
    existingItems.push(track);
    addedCount++;
  }

  if (addedCount > 0 || !row) {
    const now = Date.now();
    await db.prepare(`
      INSERT INTO playlists (id, name, items, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        items = excluded.items,
        updated_at = excluded.updated_at
    `).bind(playlistId, playlistName, JSON.stringify(existingItems), now).run();
  }

  return { addedCount, totalCount: existingItems.length, playlistName };
}

async function reconcileRunWithGitHub(run, env, ghToken) {
  if (!run || !ghToken) return run;
  const isActive = run.status === "queued" || run.status === "in_progress";
  if (!isActive) return run;

  const meta = safeParseMeta(run.meta_json);
  const now = Date.now();
  // Throttle polling once github_run_id is already linked
  if (run.github_run_id && meta.last_gh_check_at && (now - Number(meta.last_gh_check_at)) < 3500) {
    return run;
  }

  const owner = (run.owner || env.GH_OWNER || "mnswamedia").trim();
  const repo = (run.repo || env.GH_REPO || "trove").trim();
  const workflow = (run.workflow || "ingest.yml").trim();
  const ghHeaders = {
    "Authorization": `Bearer ${ghToken}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Trove-Worker"
  };

  let githubRunId = (run.github_run_id || "").trim();
  let ghRunObj = null;

  try {
    if (!githubRunId) {
      const runsRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=10`,
        { headers: ghHeaders }
      );
      if (runsRes.ok) {
        const runsJson = await runsRes.json();
        const candidates = (runsJson.workflow_runs || []).filter(r => {
          const ts = Date.parse(r.created_at || "");
          return Number.isFinite(ts) && ts >= ((run.created_at || now) - 45000);
        });
        if (candidates.length > 0) {
          // Closest created run after dispatch
          candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
          ghRunObj = candidates[0];
          githubRunId = String(ghRunObj.id);
        }
      }
    } else {
      const runRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/actions/runs/${encodeURIComponent(githubRunId)}`,
        { headers: ghHeaders }
      );
      if (runRes.ok) {
        ghRunObj = await runRes.json();
      }
    }

    if (!ghRunObj) {
      const updatedMeta = mergeMeta(run.meta_json, { last_gh_check_at: now });
      await env.DB.prepare(`UPDATE ingest_runs SET meta_json = ? WHERE id = ?`).bind(updatedMeta, run.id).run();
      return { ...run, meta_json: updatedMeta };
    }

    let runnerStep = meta.runner_step || "";
    try {
      const jobsRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/actions/runs/${encodeURIComponent(githubRunId)}/jobs?per_page=5`,
        { headers: ghHeaders }
      );
      if (jobsRes.ok) {
        const jobsJson = await jobsRes.json();
        const job = (jobsJson.jobs || [])[0];
        if (job && Array.isArray(job.steps)) {
          const activeStep = job.steps.find(s => s.status === "in_progress") ||
            [...job.steps].reverse().find(s => s.status === "completed");
          if (activeStep && activeStep.name) {
            runnerStep = activeStep.name;
          }
        }
      }
    } catch (_) {}

    const ghStatus = String(ghRunObj.status || "").toLowerCase();
    const ghConclusion = String(ghRunObj.conclusion || "").toLowerCase();
    const nextMeta = mergeMeta(run.meta_json, {
      last_gh_check_at: now,
      runner_status: ghStatus,
      runner_conclusion: ghConclusion,
      runner_step: runnerStep
    });

    let nextStatus = run.status;
    let nextPhase = run.phase || run.status;
    let nextDetail = run.phase_detail || "";
    let nextStartedAt = run.started_at;
    let nextEndedAt = run.ended_at;

    if (ghStatus === "in_progress" && run.status === "queued") {
      nextStatus = "in_progress";
      nextStartedAt = nextStartedAt || Date.parse(ghRunObj.run_started_at || ghRunObj.updated_at || "") || now;
      if (!nextPhase || nextPhase === "queued") {
        nextPhase = "setup";
        nextDetail = runnerStep ? `GitHub Runner: ${runnerStep}` : "Runner started in GitHub Actions";
      }
    } else if (ghStatus === "queued" && !nextDetail) {
      nextDetail = "Waiting for GitHub Actions runner...";
    } else if (ghStatus === "completed") {
      nextStatus = ghConclusion === "success" ? "completed" : "failed";
      nextPhase = nextStatus;
      nextDetail = ghConclusion === "success"
        ? "GitHub Actions run finished"
        : `GitHub Actions ${ghConclusion || "ended"} (${runnerStep || "workflow"})`;
      nextEndedAt = Date.parse(ghRunObj.updated_at || "") || now;

      if (nextStatus === "failed") {
        await env.DB.prepare(`
          UPDATE ingest_items
          SET status = 'failed',
              error = COALESCE(NULLIF(error, ''), ?),
              ended_at = COALESCE(ended_at, ?),
              updated_at = ?
          WHERE run_id = ? AND status IN ('pending', 'downloading')
        `).bind(`Stopped (${ghConclusion || "runner ended"})`, nextEndedAt, now, run.id).run();
      }
    }

    await env.DB.prepare(`
      UPDATE ingest_runs
      SET github_run_id = ?,
          status = ?,
          phase = ?,
          phase_detail = ?,
          meta_json = ?,
          started_at = COALESCE(started_at, ?),
          ended_at = COALESCE(ended_at, ?),
          updated_at = ?
      WHERE id = ?
    `).bind(
      githubRunId,
      nextStatus,
      nextPhase,
      nextDetail,
      nextMeta,
      nextStartedAt || null,
      nextEndedAt || null,
      now,
      run.id
    ).run();

    return {
      ...run,
      github_run_id: githubRunId,
      status: nextStatus,
      phase: nextPhase,
      phase_detail: nextDetail,
      meta_json: nextMeta,
      started_at: nextStartedAt || run.started_at,
      ended_at: nextEndedAt || run.ended_at
    };
  } catch (_) {
    return run;
  }
}

export async function handleIngest(request, env, url, { masterAuthenticated = true } = {}) {
  if (!env || !env.DB) {
    return jsonResponse({
      success: false,
      error: "D1 database binding 'DB' is missing. Please bind your D1 database in Cloudflare Worker settings."
    }, 500);
  }

  try {
    await ensureSchema(env.DB);
  } catch (err) {
    return jsonResponse({ success: false, error: "Database schema error: " + err.message }, 500);
  }

  const pathname = url.pathname.replace(/\/+$/, "");

  // ===========================================================================
  // 1. POST /ingest/dispatch (or /ingest) — Dispatch Ingestion Workflow from UI
  // ===========================================================================
  if (request.method === "POST" && (pathname === "/ingest/dispatch" || pathname === "/ingest")) {
    try {
      const body = await request.json();
      const rawTargets = body.targets || "";
      const format = (body.format || "m4a").trim().toLowerCase();
      const bucketId = (body.bucket_id || "mnswa/trove_dataset").trim();
      const hfToken = (body.hf_token || "").trim();
      const ghToken = (body.gh_token || env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
      const owner = (body.owner || env.GH_OWNER || "mnswamedia").trim();
      const repo = (body.repo || env.GH_REPO || "trove").trim();
      const ref = (body.ref || "main").trim();
      const workflowFile = (body.workflow || "ingest.yml").trim();

      const targets = parseTargetsList(rawTargets);
      if (targets.length === 0 && !body.backfill) {
        return jsonResponse({ success: false, error: "Missing required 'targets' field" }, 400);
      }

      if (!ghToken) {
        return jsonResponse({
          success: false,
          error: "GitHub Token required. Provide 'gh_token' in request body or set GH_TOKEN in Worker."
        }, 400);
      }

      const runId = "run_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      const now = Date.now();
      const totalTracks = targets.length;
      let targetPlaylistId = String(body.target_playlist_id || "").trim();
      let targetPlaylistName = String(body.target_playlist_name || "").trim();
      if (targetPlaylistId === "_queue" || targetPlaylistId === "_favorites") {
        targetPlaylistId = "";
        targetPlaylistName = "";
      }
      if (!targetPlaylistId && targetPlaylistName) {
        targetPlaylistId = "pl_" + now.toString(36) + Math.random().toString(36).slice(2, 6);
        await env.DB.prepare(`
          INSERT INTO playlists (id, name, items, updated_at)
          VALUES (?, ?, '[]', ?)
          ON CONFLICT(id) DO NOTHING
        `).bind(targetPlaylistId, targetPlaylistName, now).run();
      } else if (targetPlaylistId && !targetPlaylistName) {
        const plRow = await env.DB.prepare(
          "SELECT name FROM playlists WHERE id = ?"
        ).bind(targetPlaylistId).first();
        if (plRow && plRow.name) {
          targetPlaylistName = plRow.name;
        }
      }

      const callbackToken = generateCallbackToken();
      const callbackTokenHash = await sha256Hex(callbackToken);
      const initialMeta = JSON.stringify({
        submitted_targets: totalTracks,
        last_telemetry_at: now,
        callback_token_hash: callbackTokenHash,
        ...(targetPlaylistId ? { target_playlist_id: targetPlaylistId, target_playlist_name: targetPlaylistName || "Playlist", playlist_added_count: 0 } : {})
      });

      // Auto-close any abandoned runs older than 6 hours (GitHub max job lifetime)
      const staleCutoff = now - (6 * 60 * 60 * 1000);
      await env.DB.prepare(`
        UPDATE ingest_runs
        SET status = 'failed',
            phase = 'failed',
            phase_detail = 'Marked closed (exceeded 6h runner limit)',
            ended_at = ?,
            updated_at = ?
        WHERE status IN ('queued', 'in_progress') AND created_at < ?
      `).bind(now, now, staleCutoff).run();

      // A. Pre-populate D1: 1 row in ingest_runs, N rows in ingest_items
      const statements = [
        env.DB.prepare(`
          INSERT INTO ingest_runs (
            id, github_run_id, owner, repo, workflow, status, phase, phase_detail,
            total_tracks, succeeded_tracks, failed_tracks, skipped_tracks, format, bucket_id, meta_json, created_at, updated_at
          )
          VALUES (?, '', ?, ?, ?, 'queued', 'queued', 'Waiting for GitHub Actions runner...', ?, 0, 0, 0, ?, ?, ?, ?, ?)
        `).bind(runId, owner, repo, workflowFile, totalTracks, format, bucketId, initialMeta, now, now)
      ];

      for (let i = 0; i < targets.length; i++) {
        const targetUrl = targets[i];
        const songId = extractYouTubeId(targetUrl);
        const itemId = `item_${runId}_${i + 1}`;
        const placeholderTitle = songId ? `YouTube (${songId})` : `Target #${i + 1}`;

        statements.push(
          env.DB.prepare(`
            INSERT INTO ingest_items (id, run_id, track_index, url, song_id, title, format, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          `).bind(itemId, runId, i + 1, targetUrl, songId, placeholderTitle, format, now, now)
        );
      }

      await batchExecute(env.DB, statements);

      // B. Dispatch GitHub Actions Workflow
      const dispatchUrl = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/dispatches`;
      const workerTelemetryUrl = `${url.origin}/ingest/update`;

      const ghResponse = await fetch(dispatchUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${ghToken}`,
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Trove-Worker",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ref: ref,
          inputs: {
            targets: targets.join("\n"),
            format: format,
            bucket_id: bucketId,
            hf_token: hfToken,
            job_id: runId,
            worker_url: workerTelemetryUrl,
            callback_token: callbackToken
          }
        })
      });

      if (!ghResponse.ok && ghResponse.status !== 204) {
        let errDetail = `GitHub dispatch failed with status ${ghResponse.status}`;
        try {
          const errData = await ghResponse.json();
          errDetail = errData.message || errDetail;
        } catch (_) {}

        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = 'failed',
              phase = 'failed',
              phase_detail = ?,
              ended_at = ?,
              updated_at = ?
          WHERE id = ?
        `).bind(errDetail, Date.now(), Date.now(), runId).run();

        return jsonResponse({ success: false, error: errDetail, run_id: runId }, ghResponse.status);
      }

      return jsonResponse({
        success: true,
        run_id: runId,
        total_tracks: totalTracks,
        target_playlist_id: targetPlaylistId || null,
        target_playlist_name: targetPlaylistName || null,
        message: "Workflow dispatched to GitHub Actions successfully"
      }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to dispatch ingest run: " + err.message }, 500);
    }
  }

  // ===========================================================================
  // 2. POST /ingest/update (or /ingest/progress, /ingest/event) — State Updates from Actions Runner
  // ===========================================================================
  if (request.method === "POST" && (pathname === "/ingest/update" || pathname === "/ingest/progress" || pathname === "/ingest/event")) {
    try {
      const body = await request.json();
      const event = (body.event || "").trim().toLowerCase();
      const runId = (body.run_id || body.job_id || "").trim();
      const githubRunId = (body.github_run_id || body.run_id_gh || "").trim();
      const trackIndex = Number(body.track_index) || 0;
      const urlTarget = (body.url || "").trim();
      const songId = (body.song_id || "").trim();
      const title = (body.title || "").trim();
      const status = (body.status || "").trim().toLowerCase();
      const error = (body.error || "").trim();
      const sizeBytes = Number(body.size_bytes) || 0;
      const durationSeconds = Number(body.duration_seconds) || 0;
      const phase = (body.phase || "").trim();
      const phaseDetail = (body.phase_detail || "").trim();
      const hasSkippedTracks = typeof body.skipped_tracks === "number" && Number.isFinite(body.skipped_tracks);
      const skippedTracksBody = hasSkippedTracks ? Number(body.skipped_tracks) : null;
      const metaPatch = {
        last_telemetry_at: Date.now(),
        ...(body.meta && typeof body.meta === "object" ? body.meta : {}),
        ...(typeof body.warp_active === "boolean" ? { warp_active: body.warp_active } : {}),
        ...(typeof body.warp_renews === "number" ? { warp_renews: body.warp_renews } : {}),
        ...(typeof body.chunks_uploaded === "number" ? { chunks_uploaded: body.chunks_uploaded } : {}),
        ...(typeof body.uploaded_media === "number" ? { uploaded_media: body.uploaded_media } : {}),
        ...(typeof body.pre_skipped_archive === "number" ? { pre_skipped_archive: body.pre_skipped_archive } : {}),
        ...(typeof body.skipped_filter === "number" ? { skipped_filter: body.skipped_filter } : {}),
        ...(body.report_path ? { report_path: String(body.report_path) } : {})
      };
      const now = Date.now();

      if (!runId && !githubRunId) {
        return jsonResponse({ success: false, error: "run_id or github_run_id required" }, 400);
      }

      // Step 1: Resolve or self-heal active run row in ingest_runs
      let activeRunId = runId;
      let runRow = null;

      if (activeRunId) {
        runRow = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE id = ?`).bind(activeRunId).first();
      }

      if (!runRow && githubRunId) {
        runRow = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE github_run_id = ?`).bind(githubRunId).first();
        if (runRow) {
          activeRunId = runRow.id;
        }
      }

      if (!masterAuthenticated) {
        const { supplied } = extractSuppliedToken(request);
        const storedHash = runRow ? safeParseMeta(runRow.meta_json).callback_token_hash : "";
        const isActiveStatus = runRow && (runRow.status === "queued" || runRow.status === "in_progress");
        const withinLifetime = runRow && (now - Number(runRow.created_at || 0)) <= (6.5 * 60 * 60 * 1000);
        const tokenHash = supplied ? await sha256Hex(supplied) : "";
        const validScoped = Boolean(
          supplied &&
          storedHash &&
          isActiveStatus &&
          withinLifetime &&
          (await timingSafeStringEqual(tokenHash, storedHash))
        );
        if (!validScoped) {
          return jsonResponse({
            success: false,
            error: "Unauthorized ingest telemetry update. Invalid or expired callback token."
          }, 401, "no-store");
        }
      }

      // If still not found (only possible when masterAuthenticated), self-heal: create the run row immediately
      if (!runRow) {
        if (!activeRunId) {
          activeRunId = githubRunId ? `run_gh_${githubRunId}` : `run_${now}_${Math.random().toString(36).slice(2, 7)}`;
        }
        const totalTracks = Number(body.total_tracks) || (trackIndex > 0 ? trackIndex : 1);
        const format = (body.format || "m4a").trim().toLowerCase();
        const bucketId = (body.bucket_id || "mnswa/trove_dataset").trim();
        const mergedInitMeta = mergeMeta("{}", metaPatch);

        await env.DB.prepare(`
          INSERT INTO ingest_runs (
            id, github_run_id, status, phase, phase_detail, total_tracks, succeeded_tracks, failed_tracks, skipped_tracks,
            format, bucket_id, meta_json, started_at, created_at, updated_at
          )
          VALUES (?, ?, 'in_progress', ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
            total_tracks = CASE WHEN ? > 0 AND total_tracks = 0 THEN ? ELSE total_tracks END,
            updated_at = ?
        `).bind(
          activeRunId,
          githubRunId,
          phase || "setup",
          phaseDetail || "Runner connected",
          totalTracks,
          skippedTracksBody ?? 0,
          format,
          bucketId,
          mergedInitMeta,
          now,
          now,
          now,
          githubRunId,
          githubRunId,
          totalTracks,
          totalTracks,
          now
        ).run();

        runRow = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE id = ?`).bind(activeRunId).first();
      } else if (githubRunId && (!runRow.github_run_id || runRow.github_run_id === "")) {
        await env.DB.prepare(`
          UPDATE ingest_runs SET github_run_id = ?, updated_at = ? WHERE id = ?
        `).bind(githubRunId, now, activeRunId).run();
      }

      const isFinalEvent = event === "run_ended" || event === "run_failed" || status === "completed" || status === "finished" || status === "failed";
      const nextMetaJson = mergeMeta(runRow?.meta_json, {
        ...metaPatch,
        ...(isFinalEvent ? { callback_token_hash: null } : {})
      });

      // Step 2: Handle lifecycle events
      // Case A: Entire Run Started
      if (event === "run_started" || status === "started") {
        const totalTracks = Number(body.total_tracks) || 0;
        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = 'in_progress',
              github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
              phase = CASE WHEN ? != '' THEN ? ELSE COALESCE(NULLIF(phase, 'queued'), 'setup') END,
              phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
              total_tracks = CASE WHEN ? > 0 THEN ? ELSE total_tracks END,
              skipped_tracks = CASE WHEN ? >= 0 THEN ? ELSE skipped_tracks END,
              meta_json = ?,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ?
        `).bind(
          githubRunId, githubRunId,
          phase, phase,
          phaseDetail, phaseDetail,
          totalTracks, totalTracks,
          skippedTracksBody ?? -1, skippedTracksBody ?? 0,
          nextMetaJson,
          now,
          now,
          activeRunId
        ).run();
      }

      // Case A2: Playlist/Channel Expanded into Track Queue
      else if (event === "tracks_expanded") {
        const expandedItems = Array.isArray(body.items) ? body.items : [];
        const totalTracks = typeof body.total_tracks === "number" ? body.total_tracks : expandedItems.length;

        // Replace untouched pending placeholder rows cleanly
        await env.DB.prepare(`
          DELETE FROM ingest_items WHERE run_id = ? AND status = 'pending'
        `).bind(activeRunId).run();

        if (expandedItems.length > 0) {
          const itemFormat = (body.format || runRow?.format || "m4a").trim().toLowerCase();
          const stmts = [];
          for (let i = 0; i < expandedItems.length; i++) {
            const it = expandedItems[i] || {};
            const idx = Number(it.track_index) || (i + 1);
            const itemUrl = String(it.url || "").trim();
            if (!itemUrl) continue;
            const derivedId = String(it.song_id || extractYouTubeId(itemUrl) || "").trim();
            const itemTitle = String(it.title || (derivedId ? `YouTube (${derivedId})` : `Track #${idx}`)).trim();
            const itemDur = Number(it.duration_seconds) || 0;
            const itemId = `item_${activeRunId}_${idx}`;

            stmts.push(
              env.DB.prepare(`
                INSERT INTO ingest_items (
                  id, run_id, track_index, url, song_id, title, format, duration_seconds, status, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  url = excluded.url,
                  song_id = CASE WHEN excluded.song_id != '' THEN excluded.song_id ELSE song_id END,
                  title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END,
                  duration_seconds = CASE WHEN excluded.duration_seconds > 0 THEN excluded.duration_seconds ELSE duration_seconds END,
                  updated_at = excluded.updated_at
              `).bind(itemId, activeRunId, idx, itemUrl, derivedId, itemTitle, itemFormat, itemDur, now, now)
            );
          }
          if (stmts.length > 0) {
            await batchExecute(env.DB, stmts, 40);
          }
        }

        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = 'in_progress',
              github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
              phase = CASE WHEN ? != '' THEN ? ELSE 'downloading' END,
              phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
              total_tracks = ?,
              skipped_tracks = CASE WHEN ? >= 0 THEN ? ELSE skipped_tracks END,
              meta_json = ?,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ?
        `).bind(
          githubRunId, githubRunId,
          phase, phase,
          phaseDetail, phaseDetail,
          totalTracks,
          skippedTracksBody ?? -1, skippedTracksBody ?? 0,
          nextMetaJson,
          now,
          now,
          activeRunId
        ).run();
      }

      // Case A3: Stage / Phase Progress Ping (WARP boot/renew, playlist expanding, HF chunk upload, report)
      else if (event === "phase_update") {
        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = CASE WHEN status = 'queued' THEN 'in_progress' ELSE status END,
              github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
              phase = CASE WHEN ? != '' THEN ? ELSE phase END,
              phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
              skipped_tracks = CASE WHEN ? >= 0 THEN ? ELSE skipped_tracks END,
              meta_json = ?,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ?
        `).bind(
          githubRunId, githubRunId,
          phase, phase,
          phaseDetail, phaseDetail,
          skippedTracksBody ?? -1, skippedTracksBody ?? 0,
          nextMetaJson,
          now,
          now,
          activeRunId
        ).run();
      }

      // Case B: Individual Item Started
      else if (event === "item_started" || status === "downloading") {
        let existingItem = null;
        if (trackIndex > 0) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND track_index = ?
          `).bind(activeRunId, trackIndex).first();
        }
        if (!existingItem && urlTarget) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND url = ?
          `).bind(activeRunId, urlTarget).first();
        }
        if (!existingItem && songId) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND song_id = ?
          `).bind(activeRunId, songId).first();
        }

        if (existingItem) {
          const derivedSongId = songId || extractYouTubeId(urlTarget);
          const itemTitle = title || (derivedSongId ? `YouTube (${derivedSongId})` : "");
          await env.DB.prepare(`
            UPDATE ingest_items
            SET status = 'downloading',
                url = CASE WHEN ? != '' THEN ? ELSE url END,
                song_id = CASE WHEN ? != '' THEN ? ELSE song_id END,
                title = CASE WHEN ? != '' THEN ? ELSE title END,
                started_at = COALESCE(started_at, ?),
                updated_at = ?
            WHERE id = ?
          `).bind(
            urlTarget, urlTarget,
            derivedSongId, derivedSongId,
            itemTitle, itemTitle,
            now, now, existingItem.id
          ).run();
        } else {
          const itemId = `item_${activeRunId}_${trackIndex || Date.now().toString(36)}`;
          const derivedSongId = songId || extractYouTubeId(urlTarget);
          const itemTitle = title || (derivedSongId ? `YouTube (${derivedSongId})` : (urlTarget || `Target #${trackIndex || 1}`));
          await env.DB.prepare(`
            INSERT INTO ingest_items (id, run_id, track_index, url, song_id, title, format, status, started_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'downloading', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              status = 'downloading',
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          `).bind(
            itemId, activeRunId, trackIndex || 1, urlTarget, derivedSongId, itemTitle, "m4a", now, now, now,
            now, now
          ).run();
        }

        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = 'in_progress',
              phase = CASE WHEN ? != '' THEN ? ELSE 'downloading' END,
              phase_detail = CASE WHEN ? != '' THEN ? ELSE COALESCE(phase_detail, '') END,
              meta_json = ?,
              started_at = COALESCE(started_at, ?),
              total_tracks = CASE WHEN ? > total_tracks THEN ? ELSE total_tracks END,
              updated_at = ?
          WHERE id = ?
        `).bind(phase, phase, phaseDetail, phaseDetail, nextMetaJson, now, trackIndex, trackIndex, now, activeRunId).run();
      }

      // Case C: Individual Item Ended (Success, Failure, or Skipped)
      else if (event === "item_ended" || status === "succeeded" || status === "failed" || status === "skipped_archive") {
        const finalItemStatus = status === "succeeded" ? "succeeded" : (status === "skipped_archive" ? "skipped_archive" : "failed");

        let existingItem = null;
        if (trackIndex > 0) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND track_index = ?
          `).bind(activeRunId, trackIndex).first();
        }
        if (!existingItem && urlTarget) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND url = ?
          `).bind(activeRunId, urlTarget).first();
        }
        if (!existingItem && songId) {
          existingItem = await env.DB.prepare(`
            SELECT id FROM ingest_items WHERE run_id = ? AND song_id = ?
          `).bind(activeRunId, songId).first();
        }

        const derivedSongId = songId || extractYouTubeId(urlTarget);
        const itemFormat = (body.format || "m4a").trim().toLowerCase();

        if (existingItem) {
          await env.DB.prepare(`
            UPDATE ingest_items
            SET status = ?,
                url = CASE WHEN ? != '' THEN ? ELSE url END,
                title = CASE WHEN ? != '' THEN ? ELSE title END,
                song_id = CASE WHEN ? != '' THEN ? ELSE song_id END,
                format = CASE WHEN ? != '' THEN ? ELSE format END,
                size_bytes = CASE WHEN ? > 0 THEN ? ELSE size_bytes END,
                duration_seconds = CASE WHEN ? > 0 THEN ? ELSE duration_seconds END,
                error = ?,
                ended_at = ?,
                updated_at = ?
            WHERE id = ?
          `).bind(
            finalItemStatus,
            urlTarget, urlTarget,
            title, title,
            derivedSongId, derivedSongId,
            itemFormat, itemFormat,
            sizeBytes, sizeBytes,
            durationSeconds, durationSeconds,
            error,
            now,
            now,
            existingItem.id
          ).run();
        } else {
          const itemId = `item_${activeRunId}_${trackIndex || Date.now().toString(36)}`;
          const itemTitle = title || (derivedSongId ? `YouTube (${derivedSongId})` : (urlTarget || `Target #${trackIndex || 1}`));
          await env.DB.prepare(`
            INSERT INTO ingest_items (id, run_id, track_index, url, song_id, title, format, size_bytes, duration_seconds, status, error, started_at, ended_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              status = ?,
              title = CASE WHEN ? != '' THEN ? ELSE title END,
              song_id = CASE WHEN ? != '' THEN ? ELSE song_id END,
              format = CASE WHEN ? != '' THEN ? ELSE format END,
              size_bytes = CASE WHEN ? > 0 THEN ? ELSE size_bytes END,
              error = ?,
              ended_at = ?,
              updated_at = ?
          `).bind(
            itemId, activeRunId, trackIndex || 1, urlTarget, derivedSongId, itemTitle, itemFormat, sizeBytes, durationSeconds, finalItemStatus, error, now, now, now, now,
            finalItemStatus,
            title, title,
            derivedSongId, derivedSongId,
            itemFormat, itemFormat,
            sizeBytes, sizeBytes,
            error,
            now,
            now
          ).run();
        }

        // Dynamically recalculate run counts from ingest_items
        await env.DB.prepare(`
          UPDATE ingest_runs
          SET succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'succeeded'),
              failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'failed'),
              skipped_tracks = MAX(skipped_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'skipped_archive')),
              total_tracks = MAX(total_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?)),
              phase = CASE WHEN ? != '' THEN ? ELSE phase END,
              phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
              meta_json = ?,
              updated_at = ?
          WHERE id = ?
        `).bind(
          activeRunId, activeRunId, activeRunId, activeRunId,
          phase, phase,
          phaseDetail, phaseDetail,
          nextMetaJson,
          now,
          activeRunId
        ).run();
      }

      // Case D: Entire Run Ended / Failed
      else if (event === "run_ended" || event === "run_failed" || status === "completed" || status === "finished" || status === "failed") {
        const finalRunStatus = (event === "run_failed" || status === "failed") ? "failed" : "completed";
        const bodySucceeded = typeof body.succeeded_tracks === "number" ? body.succeeded_tracks : -1;
        const bodyFailed = typeof body.failed_tracks === "number" ? body.failed_tracks : -1;

        if (finalRunStatus === "failed") {
          await env.DB.prepare(`
            UPDATE ingest_items
            SET status = 'failed',
                error = COALESCE(NULLIF(error, ''), ?),
                ended_at = COALESCE(ended_at, ?),
                updated_at = ?
            WHERE run_id = ? AND status IN ('pending', 'downloading')
          `).bind(error || "Run aborted before track could complete", now, now, activeRunId).run();
        } else {
          // If run completed cleanly with zero pending items left unaddressed, settle any orphan pending row
          await env.DB.prepare(`
            UPDATE ingest_items
            SET status = 'skipped_archive',
                ended_at = COALESCE(ended_at, ?),
                updated_at = ?
            WHERE run_id = ? AND status = 'pending'
          `).bind(now, now, activeRunId).run();
        }

        if (bodySucceeded >= 0 && bodyFailed >= 0) {
          await env.DB.prepare(`
            UPDATE ingest_runs
            SET status = ?,
                phase = ?,
                phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
                ended_at = ?,
                succeeded_tracks = ?,
                failed_tracks = ?,
                skipped_tracks = CASE WHEN ? >= 0 THEN ? ELSE skipped_tracks END,
                total_tracks = MAX(total_tracks, ? + ?),
                meta_json = ?,
                updated_at = ?
            WHERE id = ?
          `).bind(
            finalRunStatus,
            phase || finalRunStatus,
            phaseDetail, phaseDetail,
            now,
            bodySucceeded,
            bodyFailed,
            skippedTracksBody ?? -1, skippedTracksBody ?? 0,
            bodySucceeded, bodyFailed,
            nextMetaJson,
            now,
            activeRunId
          ).run();
        } else {
          await env.DB.prepare(`
            UPDATE ingest_runs
            SET status = ?,
                phase = ?,
                phase_detail = CASE WHEN ? != '' THEN ? ELSE phase_detail END,
                ended_at = ?,
                succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'succeeded'),
                failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'failed'),
                skipped_tracks = MAX(skipped_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'skipped_archive')),
                total_tracks = MAX(total_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?)),
                meta_json = ?,
                updated_at = ?
            WHERE id = ?
          `).bind(
            finalRunStatus,
            phase || finalRunStatus,
            phaseDetail, phaseDetail,
            now,
            activeRunId, activeRunId, activeRunId, activeRunId,
            nextMetaJson,
            now,
            activeRunId
          ).run();
        }
      }

      let playlistAppendResult = null;
      const runMetaForPlaylist = safeParseMeta(nextMetaJson);
      const targetPlId = String(runMetaForPlaylist.target_playlist_id || "").trim();
      const targetPlName = String(runMetaForPlaylist.target_playlist_name || "").trim();
      if (targetPlId && Array.isArray(body.playlist_entries) && body.playlist_entries.length > 0) {
        playlistAppendResult = await appendEntriesToTargetPlaylist(
          env.DB,
          targetPlId,
          targetPlName,
          body.playlist_entries
        );
        if (playlistAppendResult.addedCount > 0) {
          const prevAdded = Number(runMetaForPlaylist.playlist_added_count || 0);
          const refreshedMeta = mergeMeta(nextMetaJson, {
            playlist_added_count: prevAdded + playlistAppendResult.addedCount
          });
          await env.DB.prepare(`
            UPDATE ingest_runs SET meta_json = ?, updated_at = ? WHERE id = ?
          `).bind(refreshedMeta, now, activeRunId).run();
        }
      }

      return jsonResponse({
        success: true,
        timestamp: now,
        run_id: activeRunId,
        ...(playlistAppendResult ? { playlist_added_count: playlistAppendResult.addedCount } : {})
      }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to record update: " + err.message }, 500);
    }
  }

  // ===========================================================================
  // 2b. POST /ingest/resolve — Manual close for stuck/orphaned run
  // ===========================================================================
  if (request.method === "POST" && pathname === "/ingest/resolve") {
    try {
      const body = await request.json().catch(() => ({}));
      const targetRunId = String(body.run_id || "").trim();
      if (!targetRunId) {
        return jsonResponse({ success: false, error: "Missing run_id" }, 400);
      }
      const now = Date.now();
      await env.DB.prepare(`
        UPDATE ingest_items
        SET status = 'failed',
            error = COALESCE(NULLIF(error, ''), 'Closed manually by user'),
            ended_at = COALESCE(ended_at, ?),
            updated_at = ?
        WHERE run_id = ? AND status IN ('pending', 'downloading')
      `).bind(now, now, targetRunId).run();

      await env.DB.prepare(`
        UPDATE ingest_runs
        SET status = 'failed',
            phase = 'failed',
            phase_detail = 'Manually closed as stalled',
            ended_at = COALESCE(ended_at, ?),
            updated_at = ?
        WHERE id = ? AND status IN ('queued', 'in_progress')
      `).bind(now, now, targetRunId).run();

      return jsonResponse({ success: true, run_id: targetRunId }, 200);
    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to resolve run: " + err.message }, 500);
    }
  }

  // ===========================================================================
  // 3. GET /ingest/status (or /ingest/progress, /ingest) — Query Latest or Specific Run + Items
  // ===========================================================================
  if (request.method === "GET" && (pathname === "/ingest/status" || pathname === "/ingest/progress" || pathname === "/ingest")) {
    try {
      const runId = url.searchParams.get("run_id") || url.searchParams.get("job_id") || url.searchParams.get("id");
      const githubRunId = url.searchParams.get("github_run_id") || url.searchParams.get("run_id_gh");

      let run = null;
      if (runId) {
        run = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE id = ?`).bind(runId).first();
      } else if (githubRunId) {
        run = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE github_run_id = ?`).bind(githubRunId).first();
      } else {
        const activeRunning = await env.DB.prepare(`
          SELECT * FROM ingest_runs
          WHERE status IN ('in_progress', 'queued')
          ORDER BY created_at DESC
          LIMIT 1
        `).first();
        if (activeRunning) {
          run = activeRunning;
        }
      }

      if (!run) {
        run = await env.DB.prepare(`
          SELECT * FROM ingest_runs
          ORDER BY created_at DESC
          LIMIT 1
        `).first();
      }

      if (!run) {
        return jsonResponse({
          success: true,
          run: null,
          items: [],
          message: "No ingestion runs found"
        });
      }

      const ghToken = (request.headers.get("X-GitHub-Token") || env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
      if (ghToken && (run.status === "queued" || run.status === "in_progress")) {
        run = await reconcileRunWithGitHub(run, env, ghToken);
      }

      const itemsResult = await env.DB.prepare(`
        SELECT * FROM ingest_items WHERE run_id = ? ORDER BY track_index ASC
      `).bind(run.id).all();

      const items = itemsResult.results || [];

      if (items.length > 0) {
        const computedSucceeded = items.filter(it => it.status === "succeeded").length;
        const computedItemSkipped = items.filter(it => it.status === "skipped_archive").length;
        const computedFailed = items.filter(it => it.status === "failed").length;
        run.succeeded_tracks = Math.max(Number(run.succeeded_tracks || 0), computedSucceeded);
        run.failed_tracks = Math.max(Number(run.failed_tracks || 0), computedFailed);
        run.skipped_tracks = Math.max(Number(run.skipped_tracks || 0), computedItemSkipped);
        run.total_tracks = Math.max(Number(run.total_tracks || 0), items.length);
      }

      return jsonResponse({
        success: true,
        run: hydrateRunObj(run),
        items: items
      }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to query status: " + err.message }, 500);
    }
  }

  // ===========================================================================
  // 4. GET /ingest/history — Query Recent Runs
  // ===========================================================================
  if (request.method === "GET" && pathname === "/ingest/history") {
    try {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 15)));
      const runsResult = await env.DB.prepare(`
        SELECT * FROM ingest_runs ORDER BY created_at DESC LIMIT ?
      `).bind(limit).all();

      return jsonResponse({
        success: true,
        runs: (runsResult.results || []).map(hydrateRunObj)
      }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to query history: " + err.message }, 500);
    }
  }

  return jsonResponse({ success: false, error: `Method ${request.method} or route ${pathname} not allowed` }, 405);
}
