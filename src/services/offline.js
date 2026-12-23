import { emitter } from "../lib/emitter.js";
import * as db from "./db.js";
import { downloadFile } from "./files.js";
import { settings } from "./settings.js";

/**
 * Songs on this device. `pinned` songs were downloaded on purpose and stay until they are removed.
 * `kept` songs belong to a playlist that is kept here (see keep.js). The others were kept automatically after listening and make room for newer ones.
 */
const info = new Map();
const active = new Map(); // path -> { promise, progress, pinned }
export const offlineChanged = emitter();

export const isSaved = (path) => info.has(path);
const isAutomatic = (row) => !row.pinned && !row.kept;
export const isDownloaded = (path) => info.has(path) && !isAutomatic(info.get(path));
export function downloadProgress(path) {
  const job = active.get(path);
  return job && !isAutomatic(job) ? job.progress : null;
}

export async function loadOfflineIndex() {
  for (const row of await db.getAll("media_info").catch(() => [])) info.set(row.path, row);
  offlineChanged.emit();
}

/** An address for the saved file, or null. The caller revokes it. */
export async function savedUrl(path) {
  const row = info.get(path);
  if (!row) return null;
  const record = await db.get("media_blobs", path).catch(() => null);
  if (!record?.blob) {
    info.delete(path);
    return null;
  }
  row.usedAt = Date.now();
  db.put("media_info", row).catch(() => {});
  return URL.createObjectURL(record.blob);
}

export async function saveOffline(track, { pinned = false, kept = false } = {}) {
  const known = info.get(track.path);
  if (known) {
    if ((!pinned || known.pinned) && (!kept || known.kept)) return;
    known.pinned ||= pinned;
    known.kept ||= kept;
    await db.put("media_info", known);
    offlineChanged.emit();
    return;
  }
  const running = active.get(track.path);
  if (running) {
    running.pinned ||= pinned;
    running.kept ||= kept;
    return running.promise;
  }
  const job = { progress: 0, pinned, kept };
  active.set(track.path, job);
  if (pinned || kept) navigator.storage?.persist?.().catch(() => {});
  job.promise = (async () => {
    try {
      let shown = 0;
      const blob = await downloadFile(track.path, {
        onProgress(progress) {
          job.progress = progress;
          if (progress - shown < 0.05) return;
          shown = progress;
          offlineChanged.emit();
        }
      });
      if (isAutomatic(job)) await makeRoom(blob.size);
      const row = { path: track.path, size: blob.size, usedAt: Date.now(), pinned: job.pinned, kept: job.kept };
      await db.transact(["media_blobs", "media_info"], "readwrite", (blobs, infos) => {
        blobs.put({ path: track.path, blob });
        infos.put(row);
      });
      info.set(track.path, row);
    } finally {
      active.delete(track.path);
      offlineChanged.emit();
    }
  })();
  offlineChanged.emit();
  return job.promise;
}

/** Which automatic copies to delete, oldest first, so that `incoming` bytes fit under `limit`. */
export function pickEvictions(rows, incoming, limit) {
  const automatic = rows.filter(isAutomatic).sort((a, b) => a.usedAt - b.usedAt);
  let total = automatic.reduce((sum, row) => sum + row.size, 0) + incoming;
  const picked = [];
  for (const row of automatic) {
    if (total <= limit) break;
    picked.push(row.path);
    total -= row.size;
  }
  return picked;
}

const makeRoom = (incoming) => removeOffline(pickEvictions([...info.values()], incoming, settings.autoSaveLimitMb * 1024 ** 2));

export async function removeOffline(paths) {
  if (!paths.length) return;
  await db.transact(["media_blobs", "media_info"], "readwrite", (blobs, infos) => {
    for (const path of paths) {
      blobs.delete(path);
      infos.delete(path);
    }
  });
  for (const path of paths) info.delete(path);
  offlineChanged.emit();
}

/** Marks the songs of kept playlists, and turns those that left them into automatic copies. */
export async function markKept(paths) {
  const changed = [...info.values()].filter((row) => Boolean(row.kept) !== paths.has(row.path));
  if (!changed.length) return;
  for (const row of changed) row.kept = paths.has(row.path);
  await db.transact("media_info", "readwrite", (infos) => { for (const row of changed) infos.put(row); });
  offlineChanged.emit();
}

/** Removes the downloads, or only the automatic copies. */
export const removeKind = (automatic) => removeOffline([...info.values()].filter((row) => isAutomatic(row) === automatic).map((row) => row.path));

export const removeAllOffline = () => removeOffline([...info.keys()]);

export function offlineUsage() {
  const rows = [...info.values()];
  const sum = (list) => list.reduce((total, row) => total + row.size, 0);
  const pinned = rows.filter((row) => !isAutomatic(row));
  return { downloads: pinned.length, downloadBytes: sum(pinned), automatic: rows.length - pinned.length, automaticBytes: sum(rows) - sum(pinned) };
}

/** Keeps a song after listening, on any network. False means that it failed and is worth another try. */
export async function autoSave(track) {
  if (!settings.autoSave || !track.size || track.size > (settings.autoSaveLimitMb * 1024 ** 2) / 4) return true;
  return saveOffline(track).then(() => true, () => false);
}

export const trimAutomaticCopies = () => makeRoom(0);
