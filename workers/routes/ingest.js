/**
 * Route Handler: Ingestion Workflow Dispatcher & Live Sync (/ingest/*)
 * Manages discrete run batches (ingest_runs) and target items (ingest_items) in Cloudflare D1.
 */

import { jsonResponse } from "../common.js";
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
        if (/^RD/i.test(listId) && vid) {
          return `https://${ytHost}/watch?v=${vid}&list=${listId}`;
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

export async function handleIngest(request, env, url) {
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

      // A. Pre-populate D1: 1 row in ingest_runs, N rows in ingest_items
      const statements = [
        env.DB.prepare(`
          INSERT INTO ingest_runs (id, github_run_id, status, total_tracks, succeeded_tracks, failed_tracks, format, bucket_id, created_at, updated_at)
          VALUES (?, '', 'queued', ?, 0, 0, ?, ?, ?, ?)
        `).bind(runId, totalTracks, format, bucketId, now, now)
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

      await env.DB.batch(statements);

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
            worker_url: workerTelemetryUrl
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
          UPDATE ingest_runs SET status = 'failed', updated_at = ? WHERE id = ?
        `).bind(Date.now(), runId).run();

        return jsonResponse({ success: false, error: errDetail, run_id: runId }, ghResponse.status);
      }

      return jsonResponse({
        success: true,
        run_id: runId,
        total_tracks: totalTracks,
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

      // If still not found, self-heal: create the run row immediately
      if (!runRow) {
        if (!activeRunId) {
          activeRunId = githubRunId ? `run_gh_${githubRunId}` : `run_${now}_${Math.random().toString(36).slice(2, 7)}`;
        }
        const totalTracks = Number(body.total_tracks) || (trackIndex > 0 ? trackIndex : 1);
        const format = (body.format || "m4a").trim().toLowerCase();
        const bucketId = (body.bucket_id || "mnswa/trove_dataset").trim();

        await env.DB.prepare(`
          INSERT INTO ingest_runs (id, github_run_id, status, total_tracks, succeeded_tracks, failed_tracks, format, bucket_id, started_at, created_at, updated_at)
          VALUES (?, ?, 'in_progress', ?, 0, 0, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
            total_tracks = CASE WHEN ? > 0 AND total_tracks = 0 THEN ? ELSE total_tracks END,
            updated_at = ?
        `).bind(
          activeRunId,
          githubRunId,
          totalTracks,
          format,
          bucketId,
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
      } else {
        // Link github_run_id if previously empty
        if (githubRunId && (!runRow.github_run_id || runRow.github_run_id === "")) {
          await env.DB.prepare(`
            UPDATE ingest_runs SET github_run_id = ?, updated_at = ? WHERE id = ?
          `).bind(githubRunId, now, activeRunId).run();
        }
      }

      // Step 2: Handle lifecycle events
      // Case A: Entire Run Started
      if (event === "run_started" || status === "started") {
        const totalTracks = Number(body.total_tracks) || 0;
        await env.DB.prepare(`
          UPDATE ingest_runs
          SET status = 'in_progress',
              github_run_id = CASE WHEN ? != '' THEN ? ELSE github_run_id END,
              total_tracks = CASE WHEN ? > 0 THEN ? ELSE total_tracks END,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ?
        `).bind(githubRunId, githubRunId, totalTracks, totalTracks, now, now, activeRunId).run();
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
              started_at = COALESCE(started_at, ?),
              total_tracks = CASE WHEN ? > total_tracks THEN ? ELSE total_tracks END,
              updated_at = ?
          WHERE id = ?
        `).bind(now, trackIndex, trackIndex, now, activeRunId).run();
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
          SET succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status IN ('succeeded', 'skipped_archive')),
              failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'failed'),
              total_tracks = MAX(total_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?)),
              updated_at = ?
          WHERE id = ?
        `).bind(activeRunId, activeRunId, activeRunId, now, activeRunId).run();
      }

      // Case D: Entire Run Ended
      else if (event === "run_ended" || status === "completed" || status === "finished") {
        const finalRunStatus = status === "failed" ? "failed" : "completed";
        const bodySucceeded = typeof body.succeeded_tracks === "number" ? body.succeeded_tracks : -1;
        const bodyFailed = typeof body.failed_tracks === "number" ? body.failed_tracks : -1;

        if (bodySucceeded >= 0 && bodyFailed >= 0) {
          await env.DB.prepare(`
            UPDATE ingest_runs
            SET status = ?,
                ended_at = ?,
                succeeded_tracks = ?,
                failed_tracks = ?,
                total_tracks = MAX(total_tracks, ? + ?),
                updated_at = ?
            WHERE id = ?
          `).bind(finalRunStatus, now, bodySucceeded, bodyFailed, bodySucceeded, bodyFailed, now, activeRunId).run();
        } else {
          await env.DB.prepare(`
            UPDATE ingest_runs
            SET status = ?,
                ended_at = ?,
                succeeded_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status IN ('succeeded', 'skipped_archive')),
                failed_tracks = (SELECT COUNT(*) FROM ingest_items WHERE run_id = ? AND status = 'failed'),
                total_tracks = MAX(total_tracks, (SELECT COUNT(*) FROM ingest_items WHERE run_id = ?)),
                updated_at = ?
            WHERE id = ?
          `).bind(finalRunStatus, now, activeRunId, activeRunId, activeRunId, now, activeRunId).run();
        }
      }

      return jsonResponse({ success: true, timestamp: now, run_id: activeRunId }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to record update: " + err.message }, 500);
    }
  }

  // ===========================================================================
  // 3. GET /ingest/status (or /ingest/progress, /ingest) — Query Latest or Specific Run + Items
  // ===========================================================================
  if (request.method === "GET" && (pathname === "/ingest/status" || pathname === "/ingest/progress" || pathname === "/ingest")) {
    try {
      const runId = url.searchParams.get("run_id") || url.searchParams.get("job_id") || url.searchParams.get("id");
      const githubRunId = url.searchParams.get("github_run_id") || url.searchParams.get("run_id_gh");

      // Check if there is an active run in progress or queued
      const activeRunning = await env.DB.prepare(`
        SELECT * FROM ingest_runs
        WHERE status IN ('in_progress', 'queued')
        ORDER BY created_at DESC
        LIMIT 1
      `).first();

      let run = null;
      if (activeRunning) {
        // Always prioritize the active running batch
        run = activeRunning;
      } else if (runId) {
        run = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE id = ?`).bind(runId).first();
      } else if (githubRunId) {
        run = await env.DB.prepare(`SELECT * FROM ingest_runs WHERE github_run_id = ?`).bind(githubRunId).first();
      }

      if (!run) {
        // Default fallback: most recent run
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

      const itemsResult = await env.DB.prepare(`
        SELECT * FROM ingest_items WHERE run_id = ? ORDER BY track_index ASC
      `).bind(run.id).all();

      const items = itemsResult.results || [];

      // Ensure counts in run object accurately reflect items
      if (items.length > 0) {
        const computedSucceeded = items.filter(it => it.status === "succeeded" || it.status === "skipped_archive").length;
        const computedFailed = items.filter(it => it.status === "failed").length;
        run.succeeded_tracks = Math.max(run.succeeded_tracks || 0, computedSucceeded);
        run.failed_tracks = Math.max(run.failed_tracks || 0, computedFailed);
        run.total_tracks = Math.max(run.total_tracks || 0, items.length);
      }

      return jsonResponse({
        success: true,
        run: run,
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
        runs: runsResult.results || []
      }, 200);

    } catch (err) {
      return jsonResponse({ success: false, error: "Failed to query history: " + err.message }, 500);
    }
  }

  return jsonResponse({ success: false, error: `Method ${request.method} or route ${pathname} not allowed` }, 405);
}
