import { debounce, emitter } from "../lib/emitter.js";
import { api, hasWorker } from "./api.js";
import * as db from "./db.js";
import { library } from "./library.js";
import { songsForRules } from "./mixes.js";
import { stats } from "./stats.js";
import { trusted } from "./tags.js";
import { applyOps, enqueue, FAVORITES, QUEUE } from "./sync-core.js";

export { FAVORITES, QUEUE };

/**
 * Playlists, liked songs and the queue. Every edit is a small change that applies here at once and
 * waits in `ops` until the Worker has confirmed it. The Worker's answer then replaces `server`, and
 * whatever is still waiting is applied on top.
 */
let server = [];
let ops = [];
let current = [];
let likedPaths = new Set();
let syncing = false;
let batchSize = 200;

export const playlistsChanged = emitter();
export const syncState = { error: null, pending: 0 };

const newId = () => crypto.randomUUID();
const save = () => db.put("kv", { server, ops }, "playlists").catch(() => {});

function rebuild() {
  current = applyOps(server, ops);
  likedPaths = new Set(itemsOf(FAVORITES).map((item) => item.path));
  syncState.pending = ops.length;
  playlistsChanged.emit();
}

export const userPlaylists = () => current.filter((playlist) => !playlist.id.startsWith("_") && !playlist.rules);
/** Playlists with rules. They have no songs of their own, see songsForRules. */
export const smartPlaylists = () => current.filter((playlist) => playlist.rules);
export const findPlaylist = (id) => current.find((playlist) => playlist.id === id);
export function itemsOf(id) {
  const playlist = findPlaylist(id);
  return playlist?.rules ? songsForRules(playlist.rules, library.tracks, { stats, tags: trusted, isLiked }) : playlist?.items || [];
}
export const isLiked = (path) => likedPaths.has(path);

const toItem = ({ path, title, artist, duration }) => ({ path, title, artist, duration });

function change(...list) {
  for (const op of list) ops = enqueue(ops, { id: newId(), ...op });
  rebuild();
  save();
  syncSoon();
}

export const addToPlaylist = (id, tracks) => change({ type: "add", playlistId: id, items: tracks.map(toItem) });
export const removeFromPlaylist = (id, paths) => change({ type: "remove", playlistId: id, paths });
export const replacePlaylist = (id, tracks) => change({ type: "set", playlistId: id, items: tracks.map(toItem) });
export const deletePlaylist = (id) => change({ type: "delete", playlistId: id });
export const toggleLike = (track) => (isLiked(track.path) ? removeFromPlaylist(FAVORITES, [track.path]) : addToPlaylist(FAVORITES, [track]));

export function createPlaylist(name, tracks = []) {
  const id = `pl_${newId()}`;
  change(
    { type: "save", playlistId: id, name: name.trim() || "Untitled" },
    ...(tracks.length ? [{ type: "add", playlistId: id, items: tracks.map(toItem) }] : [])
  );
  return id;
}

export function saveSmartPlaylist(name, rules, id = `pl_${newId()}`) {
  change({ type: "save", playlistId: id, name: name.trim() || "Untitled", rules });
  return id;
}

const realLists = () => current.filter((playlist) => !playlist.rules);
/** Playlists, likes and the queue that hold a song. */
export const listsWith = (path) => realLists().filter((playlist) => playlist.items.some((item) => item.path === path));

/** Turns one version of a list into another with small changes, so edits from other devices survive. */
function changesBetween(id, before, after) {
  const [old, now] = [before, after].map((items) => new Set(items.map((item) => item.path)));
  const added = after.filter((item) => !old.has(item.path));
  const gone = before.filter((item) => !now.has(item.path)).map((item) => item.path);
  return [
    ...(added.length ? [{ type: "add", playlistId: id, items: added.map(toItem) }] : []),
    ...(gone.length ? [{ type: "remove", playlistId: id, paths: gone }] : []),
    { type: "order", playlistId: id, paths: after.map((item) => item.path) }
  ];
}

/** Puts `keep` where the other songs were, in every list. Returns what undoSwap needs. */
export function swapSongs(paths, keep) {
  const others = new Set(paths);
  const swapped = realLists().filter((playlist) => playlist.items.some((item) => others.has(item.path))).map(({ id, items }) => {
    const seen = new Set();
    const after = items.map((item) => (others.has(item.path) ? toItem(keep) : item)).filter((item) => !seen.has(item.path) && seen.add(item.path));
    return { id, before: items, after };
  });
  if (swapped.length) change(...swapped.flatMap(({ id, before, after }) => changesBetween(id, before, after)));
  return swapped;
}
export function undoSwap(swapped) {
  if (swapped.length) change(...swapped.flatMap(({ id, before, after }) => changesBetween(id, after, before)));
}

/** Puts songs at the front of the queue, moving them if they were already in it. */
export function queueNext(tracks) {
  const first = tracks.map((track) => track.path);
  const rest = itemsOf(QUEUE).map((item) => item.path).filter((path) => !first.includes(path));
  change(
    { type: "add", playlistId: QUEUE, items: tracks.map(toItem) },
    { type: "order", playlistId: QUEUE, paths: [...first, ...rest] }
  );
}

const syncSoon = debounce(() => sync(), 800);

export async function sync() {
  if (syncing || !hasWorker() || !navigator.onLine) return;
  syncing = true;
  const sent = ops.slice(0, batchSize);
  let again = false;
  try {
    const answer = await api("/playlists/sync", { body: { ops: sent } });
    const confirmed = new Set(sent.map((op) => op.id));
    ops = ops.filter((op) => !confirmed.has(op.id));
    server = answer.playlists;
    batchSize = 200;
    syncState.error = null;
    again = ops.length > 0;
  } catch (err) {
    syncState.error = err;
    if (err.status === 400 && sent.length) { // find the one change that is refused and drop only that
      if (sent.length === 1) ops = ops.filter((op) => op !== sent[0]);
      batchSize = 1;
      again = true;
    }
  } finally {
    syncing = false;
  }
  rebuild();
  save();
  if (again) syncSoon();
}

/** Resolves when nothing is waiting, or rejects with the reason it could not be sent. */
export async function syncNow() {
  while (syncing) await new Promise((resolve) => setTimeout(resolve, 100));
  while (ops.length) {
    const before = ops.length;
    await sync();
    if (syncState.error && syncState.error.status !== 400) throw syncState.error;
    if (ops.length >= before && batchSize !== 1) throw new Error("Could not save the playlist. Try again.");
  }
}

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
}

/** Playlists, likes and the queue from the first version of the app. */
function takeOldData() {
  const old = [];
  const songs = (items) => (Array.isArray(items) ? items : [])
    .map((item) => (typeof item === "string" ? { path: item } : item)).filter((item) => item?.path).map(toItem);
  const add = (id, items) => { if (items.length) old.push({ id: newId(), type: "add", playlistId: id, items }); };
  const lists = readJson("trove_playlists_cache");
  for (const list of Array.isArray(lists) ? lists : Object.values(lists || {})) {
    if (!list?.id || !list.name || list.id.startsWith("_")) continue;
    old.push({ id: newId(), type: "save", playlistId: list.id, name: list.name });
    add(list.id, songs(list.items || list.tracks));
  }
  add(FAVORITES, songs(readJson("trove_favorites")));
  return old;
}

const OLD_KEYS = ["trove_playlists_cache", "trove_favorites", "trove_active_queue", "trove_recent_tracks"];

export async function loadPlaylists() {
  const saved = await db.get("kv", "playlists").catch(() => null);
  if (saved) ({ server, ops } = saved);
  else {
    ops = takeOldData();
    await db.put("kv", { server, ops }, "playlists");
    for (const key of OLD_KEYS) localStorage.removeItem(key);
  }
  rebuild();
  addEventListener("online", () => sync());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
  sync();
}

/** A file with everything, and the way back. Old backups from the first version work too. */
export function exportPlaylists() {
  return JSON.stringify({
    version: 3, exportedAt: new Date().toISOString(),
    playlists: userPlaylists().map(({ id, name, items }) => ({ id, name, items })),
    smart: smartPlaylists().map(({ id, name, rules }) => ({ id, name, rules })),
    favorites: itemsOf(FAVORITES)
  }, null, 2);
}

export function importPlaylists(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.playlists)) throw new Error("This is not a Trove playlist backup.");
  const songs = (items) => (items || []).map((item) => (typeof item === "string" ? { path: item } : item)).filter((item) => item?.path);
  let count = 0;
  for (const list of data.playlists) {
    if (!list?.name) continue;
    const existing = findPlaylist(list.id) || userPlaylists().find((playlist) => playlist.name === list.name);
    if (existing) addToPlaylist(existing.id, songs(list.items || list.tracks));
    else createPlaylist(String(list.name), songs(list.items || list.tracks));
    count += 1;
  }
  for (const { id, name, rules } of Array.isArray(data.smart) ? data.smart : []) {
    if (!name || !rules) continue;
    saveSmartPlaylist(String(name), rules, findPlaylist(id) ? id : undefined);
    count += 1;
  }
  const liked = songs(data.likedTracks?.length ? data.likedTracks : data.favorites);
  if (liked.length) addToPlaylist(FAVORITES, liked);
  return count;
}
