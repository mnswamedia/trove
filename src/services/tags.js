import { debounce, emitter } from "../lib/emitter.js";
import { SONGS_AT_ONCE, tagSource } from "../../workers/tags.js";
import { api, hasWorker } from "./api.js";
import * as db from "./db.js";
import { library, libraryChanged } from "./library.js";
import { settings, settingsChanged } from "./settings.js";

/**
 * Tags of songs, the same on all devices (workers/routes/tags.js). Gemini tags the untagged songs when the
 * button in Settings is pressed, and by itself once enough of them wait. The first run is a trial to look at.
 */
const ENOUGH = 4;

let rows = new Map(); // path -> {path, tags, source, edited}
let fresh = false; // the Worker has answered since the app was opened
export const tagging = { approved: false, automatic: false, callsLeft: 0, retryAt: 0, running: null }; // running: {done, total}
export const tagsChanged = emitter();

/** The tags to choose songs by. Songs that Gemini did not recognise have none. */
export let trusted = new Map(); // path -> tags
export const tagRow = (path) => rows.get(path);

function changed() {
  trusted = new Map([...rows.values()].filter((row) => row.tags.confidence !== "low").map((row) => [row.path, row.tags]));
  tagsChanged.emit();
}

const save = () => db.put("kv", { source: settings.workerUrl, rows: [...rows.values()] }, "tags").catch(() => {});

export async function loadTags() {
  const saved = await db.get("kv", "tags").catch(() => null);
  if (saved?.source !== settings.workerUrl) return;
  rows = new Map(saved.rows.map((row) => [row.path, row]));
  changed();
}

export async function refreshTags() {
  if (!hasWorker()) return;
  const source = settings.workerUrl;
  const answer = await api("/tags").catch(() => null);
  if (!answer || source !== settings.workerUrl) return;
  rows = new Map(answer.songs.map((row) => [row.path, row]));
  Object.assign(tagging, answer.state);
  fresh = true;
  changed();
  save();
  soon();
}

const isTagged = (track) => {
  const row = rows.get(track.path);
  return Boolean(row) && (row.edited || row.source === tagSource(track));
};
const songs = () => library.tracks.filter((track) => track.kind === "music");
export const untagged = () => songs().filter((track) => !isTagged(track));
/** Songs that Gemini did not recognise. */
export const unsure = () => songs().filter((track) => isTagged(track) && rows.get(track.path).tags.confidence === "low");
export const tagged = () => songs().filter(isTagged);

function use(answer, paths) {
  for (const path of paths) rows.delete(path);
  for (const row of answer.songs) rows.set(row.path, row);
  Object.assign(tagging, answer.state);
  changed();
  save();
}

let stopping = false;
export const stopTagging = () => { stopping = true; };

/** Tags what is untagged, 40 songs at a time. Returns the songs that were tagged. `trial` stops after the first 40. */
export async function tagUntagged({ trial = false, automatic = false } = {}) {
  if (tagging.running) return [];
  const waiting = untagged().slice(0, trial ? SONGS_AT_ONCE : undefined);
  const done = [];
  stopping = false;
  tagging.running = { done: 0, total: waiting.length };
  tagsChanged.emit();
  try {
    for (let start = 0; start < waiting.length && !stopping; start += SONGS_AT_ONCE) {
      const part = waiting.slice(start, start + SONGS_AT_ONCE);
      const body = { automatic, songs: part.map(({ path, title, artist, album, duration }) => ({ path, title, artist, album, seconds: duration })) };
      const answer = await api("/tags/run", { body, timeout: 120000 });
      tagging.running.done += part.length;
      done.push(...part);
      use(answer, part.map((track) => track.path));
    }
  } finally {
    tagging.running = null;
    tagsChanged.emit();
  }
  return done;
}

/** Corrects tags by hand. `change(tags)` returns the new tags, or null to leave the song untagged. */
export async function correctTags(tracks, change) {
  for (let start = 0; start < tracks.length; start += 500) {
    const part = tracks.slice(start, start + 500);
    const answer = await api("/tags", {
      method: "PUT", body: { songs: part.map((track) => ({ path: track.path, title: track.title, artist: track.artist, tags: change(rows.get(track.path)?.tags || {}) })) }
    });
    use(answer, part.map((track) => track.path));
  }
}

export async function saveTagging(patch) {
  const { state } = await api("/tags/settings", { method: "PUT", body: patch });
  Object.assign(tagging, state);
  tagsChanged.emit();
  soon();
}

const soon = debounce(() => {
  const { approved, automatic, running, retryAt } = tagging;
  if (!fresh || !approved || !automatic || running || Date.now() < retryAt || library.status !== "ready" || library.error || !navigator.onLine) return;
  if (untagged().length < ENOUGH) return;
  tagUntagged({ automatic: true }).catch(() => { tagging.retryAt = Date.now() + 3600000; }); // the Worker keeps the same pause
}, 3000);

export function startTagging() {
  libraryChanged.on(soon);
  settingsChanged.on((names) => {
    if (!names.has("workerUrl") && !names.has("workerKey")) return;
    if (names.has("workerUrl")) {
      rows = new Map();
      fresh = false;
      Object.assign(tagging, { approved: false, automatic: false });
      changed();
    }
    refreshTags();
  });
  return refreshTags();
}
