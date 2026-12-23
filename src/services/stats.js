import { emitter } from "../lib/emitter.js";
import { api, hasWorker } from "./api.js";
import * as db from "./db.js";
import { EMPTY_STATS } from "./mixes.js";

/** How often and when each song was played, on all devices. Kept here too, so it works offline. */
export let stats = EMPTY_STATS;
export const statsChanged = emitter();

function use({ songs, pairs }) {
  const next = { songs: new Map(songs.map(([path, plays, last]) => [path, { plays, last }])), pairs: new Map() };
  for (const [first, second, times] of pairs) {
    if (!next.pairs.has(first)) next.pairs.set(first, new Map());
    next.pairs.get(first).set(second, times);
  }
  stats = next;
  statsChanged.emit();
}

export async function loadStats() {
  const saved = await db.get("kv", "stats").catch(() => null);
  if (saved) use(saved);
}

export async function refreshStats() {
  if (!hasWorker()) return;
  const answer = await api("/metrics/songs").catch(() => null);
  if (!answer) return;
  const { songs, pairs } = answer;
  use({ songs, pairs });
  db.put("kv", { songs, pairs }, "stats").catch(() => {});
}

/** Counts a listen here at once. The Worker gets it from listens.js. */
export function countListen(path, at = Date.now()) {
  const songs = new Map(stats.songs);
  songs.set(path, { plays: (songs.get(path)?.plays || 0) + 1, last: at });
  stats = { ...stats, songs };
  statsChanged.emit();
}
