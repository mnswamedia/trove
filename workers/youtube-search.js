import { HttpError } from "./common.js";

/**
 * Searches YouTube with Google's official API, because YouTube refuses unofficial searches from
 * Cloudflare. About 100 searches a day are free, and every page counts. So answers are kept for a day.
 */
const API = "https://www.googleapis.com/youtube/v3";
const DAY_MS = 86400000;

async function ask(env, endpoint, params) {
  let response;
  try {
    response = await fetch(`${API}/${endpoint}?${new URLSearchParams(params)}`, {
      headers: { "X-Goog-Api-Key": env.YOUTUBE_API_KEY.trim() }, signal: AbortSignal.timeout(10000)
    });
  } catch (_) {
    throw new HttpError(502, "YouTube did not answer. Try again.");
  }
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;
  const reason = body.error?.errors?.[0]?.reason || body.error?.status || "";
  console.warn("YouTube API:", response.status, reason, body.error?.message);
  if (response.status === 429 || /quota|limitExceeded/i.test(reason)) {
    throw new HttpError(429, "Today's YouTube searches are used up. The limit resets at midnight Pacific Time.");
  }
  if (/api key/i.test(body.error?.message)) throw new HttpError(502, "Google does not accept the YOUTUBE_API_KEY secret. Check the key.");
  if (response.status === 403) throw new HttpError(502, `Google refused the search (${reason || 403}). Check that YouTube Data API v3 is enabled and that the key may use it.`);
  throw new HttpError(502, `YouTube search failed (${[response.status, reason].filter(Boolean).join(", ")}).`);
}

/** "PT1H2M3S" -> 3723 */
function secondsOf(text) {
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text || "") || [];
  return days * 86400 + hours * 3600 + minutes * 60 + Number(seconds);
}
function clock(total) {
  const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  if (!parts[0]) parts.shift();
  return parts.map((part, i) => (i ? String(part).padStart(2, "0") : part)).join(":");
}

async function fetchPage(env, query, pageToken) {
  const found = await ask(env, "search", { part: "id", type: "video", maxResults: 25, q: query, ...(pageToken && { pageToken }) });
  const ids = [...new Set((found.items || []).map((item) => item.id?.videoId).filter(Boolean))];
  const details = ids.length ? await ask(env, "videos", { part: "snippet,contentDetails", id: ids.join(",") }) : {};
  const byId = new Map((details.items || []).map((item) => [item.id, item]));
  const videos = ids.map((id) => byId.get(id)).filter(Boolean)
    .map(({ id, snippet, contentDetails }) => ({ id, title: snippet.title, channel: snippet.channelTitle, seconds: secondsOf(contentDetails?.duration) }))
    .filter((video) => video.seconds > 60) // no Shorts of up to a minute, and no live streams, which have no length
    .map(({ seconds, ...video }) => ({ ...video, duration: clock(seconds), thumbnail: `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg` }));
  return { success: true, videos, playlists: [], continuation_token: found.nextPageToken ? `${found.nextPageToken} ${query}` : null };
}

/** One page of videos. A continuation is the page's token and the words, because Google wants both. */
export async function searchVideos(env, { query, continuation }) {
  let pageToken = "";
  if (continuation) {
    [, pageToken, query] = /^([\w=-]+) (.+)$/s.exec(continuation) || [];
    if (!query) throw new HttpError(400, "Unknown continuation.");
  }
  const key = `${pageToken} ${query.toLowerCase()}`;
  const saved = await env.DB.prepare("SELECT result_json FROM youtube_searches WHERE key = ? AND created_at > ?").bind(key, Date.now() - DAY_MS).first();
  if (saved) return JSON.parse(saved.result_json);
  if (!env.YOUTUBE_API_KEY) throw new HttpError(503, "The YOUTUBE_API_KEY secret is not set on the Worker, so YouTube cannot be searched.");
  const result = await fetchPage(env, query, pageToken);
  await env.DB.prepare("INSERT OR REPLACE INTO youtube_searches (key, result_json, created_at) VALUES (?, ?, ?)").bind(key, JSON.stringify(result), Date.now()).run();
  return result;
}
