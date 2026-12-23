import { emitter } from "../lib/emitter.js";
import { toast } from "../lib/toast.js";
import { plural } from "../lib/format.js";
import { extractYouTubeId } from "../../workers/youtube.js";
import { api, hasWorker } from "./api.js";
import { library, refreshLibrary } from "./library.js";
import { findPlaylist, queueNext, sync, syncNow } from "./playlists.js";

/**
 * Downloads that run on GitHub Actions. The Worker keeps the state. This module watches it, whether
 * or not the Activity panel is open, and adds new songs to the library as they arrive.
 */
const FOLLOWED = "trove_followed_runs"; // {runId: {next: [video IDs]}}, so a reload loses nothing
export const ingest = { run: null, items: [], error: null };
export const ingestChanged = emitter();

let timer = 0;
let watchers = 0; // open panels that want quick updates
let seenRun = null;
let seenDone = 0;
let checking = null;

export const isActive = (run) => run?.status === "queued" || run?.status === "in_progress";

const readFollowed = () => {
  try { return JSON.parse(localStorage.getItem(FOLLOWED)) || {}; } catch (_) { return {}; }
};
const writeFollowed = (value) => localStorage.setItem(FOLLOWED, JSON.stringify(value));

/** Starts a download. `playNext` puts the songs in the queue once they have arrived. */
export async function startIngest(targets, { format = "m4a", playlistId = "", playNext = false, backfill = false } = {}) {
  if (playlistId) await syncNow(); // the runner adds songs to a playlist the Worker must already know
  const answer = await api("/ingest/dispatch", {
    body: {
      targets, format, request_id: crypto.randomUUID(), backfill,
      ...(playlistId && { target_playlist_id: playlistId, target_playlist_name: findPlaylist(playlistId)?.name || "" })
    },
    timeout: 45000
  });
  const ids = playNext ? targets.map(extractYouTubeId).filter(Boolean) : [];
  writeFollowed({ ...readFollowed(), [answer.run_id]: { next: ids, backfill } });
  checkIngest();
  return answer;
}

export function checkIngest() {
  clearTimeout(timer);
  checking ||= check().finally(() => { checking = null; });
  return checking;
}

async function check() {
  if (!hasWorker()) return;
  try {
    const { run, items } = await api("/ingest/status");
    Object.assign(ingest, { run, items: items || [], error: null });
  } catch (err) {
    ingest.error = err;
  }
  ingestChanged.emit();
  await takeResults();
  const active = isActive(ingest.run);
  if (document.hidden || (!active && !watchers)) return;
  clearTimeout(timer);
  timer = setTimeout(checkIngest, active ? (watchers ? 3000 : 10000) : 30000);
}

async function takeResults() {
  const { run, items } = ingest;
  if (!run) return;
  const followed = readFollowed();
  const job = followed[run.id];
  const finished = !isActive(run);
  const done = items.filter((item) => item.status === "succeeded").length;
  if (seenRun !== run.id) {
    seenRun = run.id;
    seenDone = finished && !job ? done : 0; // an old, finished run is nothing new
  }
  // New songs are in the library after an upload. While a run is busy, wait for a few at a time.
  if (done > seenDone && (finished || seenDone === 0 || done - seenDone >= 5)) {
    seenDone = done;
    await refreshLibrary();
    if (run.meta?.target_playlist_id) sync();
  }
  let announced = false;
  for (const [id, { next }] of Object.entries(followed)) {
    const arrived = next.map((videoId) => library.byVideoId.get(videoId)).filter(Boolean);
    if (arrived.length) {
      queueNext(arrived);
      announced = true;
      toast(arrived.length === 1 ? `"${arrived[0].title}" plays next.` : `${plural(arrived.length, "song")} play next.`);
    }
    followed[id].next = next.filter((videoId) => !library.byVideoId.has(videoId));
    if (id !== run.id && !followed[id].next.length) delete followed[id];
  }
  if (job && finished) {
    if (job.backfill) await refreshLibrary();
    delete followed[run.id];
    if (run.failed_tracks) toast(`${plural(run.failed_tracks, "download")} failed. See Activity.`, { duration: 5000 });
    else if (job.backfill) toast("The song list was rebuilt.");
    else if (!announced) toast(done ? `${plural(done, "new song")} added.` : "Nothing new to download.");
  }
  writeFollowed(followed);
}

/** Quick updates while a panel is open. Returns a function that stops them. */
export function watchIngest() {
  watchers += 1;
  checkIngest();
  return () => { watchers -= 1; };
}

export const loadHistory = async () => (await api("/ingest/history", { params: { limit: 20 } })).runs;
export const loadRun = (runId) => api("/ingest/status", { params: { run_id: runId } });

export async function closeStuckRun(runId) {
  await api("/ingest/resolve", { body: { run_id: runId } });
  await checkIngest();
}

document.addEventListener("visibilitychange", () => { if (!document.hidden) checkIngest(); });
addEventListener("online", checkIngest);
