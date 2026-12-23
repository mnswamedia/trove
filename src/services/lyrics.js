import { debounce } from "../lib/emitter.js";
import { api, hasWorker } from "./api.js";
import * as db from "./db.js";

const keyOf = (path, engine) => `${path}::${engine}`;
const hasWords = (data) => Boolean(data && (data.lines?.length || data.lyrics || data.syncedLyrics || data.plainLyrics));

const saveLocal = (path, engine, data) => db.put("lyrics", { path: keyOf(path, engine), data, cachedAt: Date.now() }).catch(() => {});

/** Lyrics for a song: from this device, then from the Worker's database, then a new search. */
export async function loadLyrics(track, engine, { fresh = false, signal } = {}) {
  const local = (await db.get("lyrics", keyOf(track.path, engine)).catch(() => null))?.data;
  if (!fresh && hasWords(local)) return local;
  if (!hasWorker()) throw new Error("Add the Worker in Settings to load lyrics.");

  const cached = await api("/lyrics/cache", { params: { path: track.path, engine }, signal })
    .then((answer) => answer.data)
    .catch((err) => { if (err.status === 404) return null; throw err; });
  if (!fresh && hasWords(cached)) {
    saveLocal(track.path, engine, cached);
    return cached;
  }

  const { path, title, artist } = track;
  const duration = Math.round(track.duration || 0);
  const found = engine === "gemini"
    ? await api("/lyrics/ai", { body: { path, title, artist, duration, fresh }, timeout: 120000, signal })
    : await api("/lyrics", { params: { videoId: track.youtubeId, title, artist, duration, ...(fresh && { fresh: 1 }) }, timeout: 45000, signal });
  const data = { ...found, syncOffsetSec: cached?.syncOffsetSec ?? local?.syncOffsetSec ?? 0 };
  saveLocal(path, engine, data);
  if (engine === "standard") api("/lyrics/cache", { method: "PUT", body: { path, engine, data } }).catch(() => {});
  return data;
}

const sendOffset = debounce((path, engine, syncOffsetSec) => {
  if (hasWorker()) api("/lyrics/cache", { method: "PUT", body: { path, engine, syncOffsetSec } }).catch(() => {});
}, 1000);

export function saveOffset(track, engine, data, offset) {
  data.syncOffsetSec = offset;
  saveLocal(track.path, engine, data);
  sendOffset(track.path, engine, offset);
}
