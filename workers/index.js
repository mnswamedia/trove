/**
 * Trove API on Cloudflare Workers.
 *
 * Secrets: API_KEY (the password of the app), HF_TOKEN (the library, read and write), GH_TOKEN (to start
 * downloads), GEMINI_API_KEY (optional, for AI lyrics and song tags), YOUTUBE_API_KEY (optional, for YouTube search).
 * Database: D1 binding "DB". The Worker creates and updates the tables itself, see schema.js.
 */
import { HttpError, handleCors, jsonResponse, requireApiKey } from "./common.js";
import { handleFiles } from "./routes/files.js";
import { checkActiveRuns, handleIngest, handleIngestUpdate, handleRunnerToken } from "./routes/ingest.js";
import { handleLibrary } from "./routes/library.js";
import { handleLyrics } from "./routes/lyrics.js";
import { cleanUpHistory, handleMetrics } from "./routes/metrics.js";
import { handlePlayback } from "./routes/playback.js";
import { handlePlaylists } from "./routes/playlists.js";
import { handleRecommendations } from "./routes/recommendations.js";
import { handleTags } from "./routes/tags.js";
import { ensureSchema } from "./schema.js";

const ROUTES = {
  playlists: handlePlaylists,
  metrics: handleMetrics,
  lyrics: handleLyrics,
  recommendations: handleRecommendations,
  ingest: handleIngest,
  files: handleFiles,
  library: handleLibrary,
  playback: handlePlayback,
  tags: handleTags
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  await ensureSchema(env.DB);
  // The GitHub runner uses a token that works for one run only, checked inside this handler.
  if (request.method === "POST" && pathname === "/ingest/update") {
    return handleIngestUpdate(request, env);
  }
  if (request.method === "POST" && pathname === "/ingest/token") return handleRunnerToken(request, env);

  await requireApiKey(request, env);

  if (pathname === "/health") {
    return jsonResponse({
      success: true,
      library: Boolean(env.HF_TOKEN),
      github: Boolean(env.GH_TOKEN || env.GITHUB_TOKEN),
      gemini: Boolean(env.GEMINI_API_KEY),
      youtube: Boolean(env.YOUTUBE_API_KEY)
    });
  }

  const handler = ROUTES[pathname.split("/")[1]];
  if (!handler) throw new HttpError(404, "Unknown route.");
  return handler(request, env, url, ctx);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return handleCors();
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ success: false, error: err.message }, err.status);
      console.error(err);
      return jsonResponse({ success: false, error: "Server error." }, 500);
    }
  },

  async scheduled(event, env) {
    await ensureSchema(env.DB);
    await checkActiveRuns(env);
    if (event.cron !== "*/15 * * * *") await cleanUpHistory(env.DB);
  }
};
