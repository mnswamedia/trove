import { toast } from "../lib/toast.js";
import { library, libraryChanged, trackFor } from "./library.js";
import { isSaved, markKept, saveOffline } from "./offline.js";
import { FAVORITES, findPlaylist, itemsOf, playlistsChanged } from "./playlists.js";
import { tagsChanged } from "./tags.js";

/**
 * Playlists that are kept on this device. Songs added to them later are downloaded too, and songs that
 * leave them become normal automatic copies, which make room for newer ones.
 */
const KEY = "trove_kept_playlists";
let ids = [];
try { ids = JSON.parse(localStorage.getItem(KEY)) || []; } catch (_) {}

let ready = false;
let running = false;
let again = false;
let full = false; // no space left: do not try until the user changes something
let retry = 0;
let failures = 0;

export const isKept = (id) => ids.includes(id);
export const inKeptPlaylist = (path) => ids.some((id) => itemsOf(id).some((item) => item.path === path));

function save(next) {
  ids = next;
  localStorage.setItem(KEY, JSON.stringify(ids));
  full = false;
  failures = 0;
}

export function setKept(id, on) {
  save(on ? [...new Set([...ids, id])] : ids.filter((other) => other !== id));
  return keepUp();
}

export function forgetKept() {
  save([]);
  return keepUp();
}

const wanted = () => new Map(ids.flatMap((id) => itemsOf(id)).map(trackFor).filter((track) => !track.missing).map((track) => [track.path, track]));

/** Downloads what is missing, one song after another, so playback keeps enough bandwidth. */
async function keepUp() {
  if (!ready || library.status !== "ready") return;
  if (running) { again = true; return; }
  running = true;
  clearTimeout(retry);
  try {
    do {
      again = false;
      if (ids.some((id) => id !== FAVORITES && !findPlaylist(id))) save(ids.filter((id) => id === FAVORITES || findPlaylist(id))); // deleted
      const songs = wanted();
      await markKept(new Set(songs.keys()));
      const next = !full && navigator.onLine && [...songs.values()].find((track) => !isSaved(track.path));
      if (!next) break;
      await saveOffline(next, { kept: true });
      failures = 0;
      again = true;
    } while (again);
  } catch (err) {
    if (err.name === "QuotaExceededError") {
      full = true;
      toast("There is not enough space on this device for the rest of your kept playlists.", { duration: 6000 });
    } else if (failures++ < 5) retry = setTimeout(keepUp, 30000 * 2 ** failures);
  } finally {
    running = false;
  }
}

export function startKeeping() {
  ready = true;
  for (const source of [playlistsChanged, libraryChanged, tagsChanged]) source.on(keepUp);
  addEventListener("online", () => { failures = 0; keepUp(); });
  keepUp();
}
