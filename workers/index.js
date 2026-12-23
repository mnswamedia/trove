/**
 * Trove API on Cloudflare Workers.
 *
 * Secrets: API_KEY (the password of the app), HF_TOKEN (the library, read and write), GH_TOKEN (to start
 * downloads), GEMINI_API_KEY (optional, for AI lyrics).
 * Database: D1 binding "DB". Create or update tables with `npm run worker:migrate`.
 */
import { HttpError, handleCors, jsonResponse, requireApiKey } from "./common.js";
import { handleFiles } from "./routes/files.js";
import { handleIngest, handleIngestUpdate, handleRunnerToken } from "./routes/ingest.js";
import { handleLyrics } from "./routes/lyrics.js";
import { cleanUpHistory, handleMetrics } from "./routes/metrics.js";
import { handlePlaylists } from "./routes/playlists.js";
import { handleRecommendations } from "./routes/recommendations.js";

const ROUTES = {
  playlists: handlePlaylists,
  metrics: handleMetrics,
  lyrics: handleLyrics,
  recommendations: handleRecommendations,
  ingest: handleIngest,
  files: handleFiles
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  // The GitHub runner uses a token that works for one run only, checked inside this handler.
  if (request.method === "POST" && pathname === "/ingest/update") {
    return handleIngestUpdate(request, env);
  }
  if (request.method === "POST" && pathname === "/ingest/token") return handleRunnerToken(request, env);

  await requireApiKey(request, env);

  if (pathname === "/health") {
    await env.DB.prepare("SELECT 1 FROM playlist_items LIMIT 1").first();
    return jsonResponse({
      success: true,
      library: Boolean(env.HF_TOKEN),
      github: Boolean(env.GH_TOKEN || env.GITHUB_TOKEN),
      gemini: Boolean(env.GEMINI_API_KEY)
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
      const missingTable = /no such (table|column)/i.test(err?.message || "");
      return jsonResponse(
        { success: false, error: missingTable ? "Database is out of date. Run the D1 migrations." : "Server error." },
        500
      );
    }
  },

  async scheduled(_event, env) {
    await cleanUpHistory(env.DB);
  }
};
