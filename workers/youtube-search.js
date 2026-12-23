import { HttpError } from "./common.js";

/**
 * Searches YouTube with Google's official API, because YouTube refuses unofficial searches from
 * Cloudflare. About 100 searches a day are free, and every page counts. So answers are kept for a day.
 * Reading playlists and videos has its own limit of 10,000 requests a day.
 */
const API = "https://www.googleapis.com/youtube/v3";
const DAY_MS = 86400000;

// Without this YouTube also sends every description, which takes long to read.
const FIELDS = {
  search: "nextPageToken,items/id",
  videos: "items(id,snippet(title,channelTitle),contentDetails/duration)",
  playlists: "items(id,snippet(title,channelTitle,publishedAt),contentDetails/itemCount)",
  playlistItems: "nextPageToken,items/snippet(publishedAt,resourceId/videoId)"
};

async function ask(env, endpoint, params) {
  let response;
  try {
    response = await fetch(`${API}/${endpoint}?${new URLSearchParams({ ...params, fields: FIELDS[endpoint] })}`, {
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

async function readVideos(env, ids) {
  const { items = [] } = ids.length ? await ask(env, "videos", { part: "snippet,contentDetails", id: ids.join(",") }) : {};
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(({ id, snippet, contentDetails }) => {
    const seconds = secondsOf(contentDetails?.duration);
    return { id, title: snippet.title, channel: snippet.channelTitle, seconds, duration: clock(seconds), thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` };
  }).filter((video) => video.seconds > 60); // no Shorts of up to a minute, and no live streams, which have no length
}

async function fetchPage(env, query, pageToken) {
  const found = await ask(env, "search", { part: "id", type: "video", maxResults: 25, q: query, ...(pageToken && { pageToken }) });
  const ids = [...new Set((found.items || []).map((item) => item.id?.videoId).filter(Boolean))];
  return { success: true, videos: await readVideos(env, ids), playlists: [], continuation_token: found.nextPageToken ? `${found.nextPageToken} ${query}` : null };
}

/** Takes an answer of the last day from the database, or asks YouTube and keeps the answer. */
async function remember(env, key, fetchAnswer) {
  const saved = await env.DB.prepare("SELECT result_json FROM youtube_searches WHERE key = ? AND created_at > ?").bind(key, Date.now() - DAY_MS).first();
  if (saved) return JSON.parse(saved.result_json);
  if (!env.YOUTUBE_API_KEY) throw new HttpError(503, "The YOUTUBE_API_KEY secret is not set on the Worker, so YouTube cannot be searched.");
  const result = await fetchAnswer();
  await env.DB.prepare("INSERT OR REPLACE INTO youtube_searches (key, result_json, created_at) VALUES (?, ?, ?)").bind(key, JSON.stringify(result), Date.now()).run();
  return result;
}

// One search for playlists makes 2 + 10 * 2 * 2 = 42 requests. A free Worker may make 50.
const PLAYLISTS = 10;
const PAGES = 2; // of 50 songs
const LEAST_SONGS = 6;
const LONGEST_SONG = 20 * 60; // longer ones are mostly jukeboxes with many songs in one video

async function readPlaylist(env, { id, snippet, contentDetails }) {
  const items = [];
  let pageToken = "";
  for (let page = 0; page < PAGES; page += 1) {
    const answer = await ask(env, "playlistItems", { part: "snippet", playlistId: id, maxResults: 50, ...(pageToken && { pageToken }) });
    items.push(...(answer.items || []));
    pageToken = answer.nextPageToken;
    if (!pageToken) break;
  }
  const ids = [...new Set(items.map((item) => item.snippet?.resourceId?.videoId).filter(Boolean))];
  const videos = (await Promise.all([ids.slice(0, 50), ids.slice(50)].map((part) => readVideos(env, part)))).flat();
  const songs = videos.filter((video) => video.seconds <= LONGEST_SONG);
  if (songs.length < LEAST_SONGS || songs.length < videos.length / 2) return null;
  return {
    id, title: snippet.title, channel: snippet.channelTitle, count: contentDetails.itemCount, thumbnail: songs[0].thumbnail, songs,
    updatedAt: Math.max(...items.map((item) => Date.parse(item.snippet?.publishedAt) || 0), Date.parse(snippet.publishedAt) || 0) // when a song was last added
  };
}

/** Public playlists for some words, each with its first 100 songs. */
export const searchPlaylists = (env, query) => remember(env, `playlists ${query.toLowerCase()}`, async () => {
  const found = await ask(env, "search", { part: "id", type: "playlist", maxResults: 25, q: query });
  const ids = [...new Set((found.items || []).map((item) => item.id?.playlistId).filter(Boolean))];
  if (!ids.length) return { success: true, playlists: [] };
  const { items = [] } = await ask(env, "playlists", { part: "snippet,contentDetails", id: ids.join(","), maxResults: 50 });
  const byId = new Map(items.map((item) => [item.id, item]));
  const best = ids.map((id) => byId.get(id)).filter((item) => item?.contentDetails.itemCount >= LEAST_SONGS).slice(0, PLAYLISTS);
  const read = await Promise.allSettled(best.map((item) => readPlaylist(env, item)));
  if (read.length && read.every((result) => result.status === "rejected")) throw read[0].reason;
  return { success: true, playlists: read.map((result) => result.value).filter(Boolean) };
});

/** One page of videos. A continuation is the page's token and the words, because Google wants both. */
export async function searchVideos(env, { query, continuation }) {
  let pageToken = "";
  if (continuation) {
    [, pageToken, query] = /^([\w=-]+) (.+)$/s.exec(continuation) || [];
    if (!query) throw new HttpError(400, "Unknown continuation.");
  }
  return remember(env, `${pageToken} ${query.toLowerCase()}`, () => fetchPage(env, query, pageToken));
}
