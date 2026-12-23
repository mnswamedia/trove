import { emitter } from "../lib/emitter.js";
import * as db from "./db.js";
import { fetchFile, listFiles } from "./files.js";
import { settings } from "./settings.js";
import { buildLibrary, metadataPath, videoIdOf } from "./tracks.js";

export const library = {
  tracks: [],
  byPath: new Map(),
  byVideoId: new Map(),
  status: "empty", // empty | loading | ready
  error: null
};
export const libraryChanged = emitter();

let refreshing = null;

function show(tracks) {
  library.tracks = tracks;
  library.byPath = new Map(tracks.map((track) => [track.path, track]));
  library.byVideoId = new Map(tracks.filter((track) => track.youtubeId).map((track) => [track.youtubeId, track]));
}

/** Shows the copy from the last visit straight away. */
export async function loadSavedLibrary() {
  const saved = await db.get("kv", "library").catch(() => null);
  if (saved?.source !== settings.workerUrl || !saved.tracks?.length) return;
  show(saved.tracks);
  library.status = "ready";
  libraryChanged.emit();
}

async function readManifest() {
  try {
    return await (await fetchFile("downloads.json")).json();
  } catch (err) {
    if (err.status === 404) return [];
    throw err;
  }
}

/** Reads the library again. Calls made while one is running share its result. */
export function refreshLibrary() {
  refreshing ||= (async () => {
    const source = settings.workerUrl;
    library.status = "loading";
    library.error = null;
    libraryChanged.emit();
    try {
      const [files, manifest] = await Promise.all([listFiles(), readManifest()]);
      if (source !== settings.workerUrl) return;
      const tracks = buildLibrary(files, manifest);
      show(tracks);
      db.put("kv", { source, tracks }, "library").catch(() => {});
    } catch (err) {
      library.error = err;
    } finally {
      library.status = library.tracks.length || !library.error ? "ready" : "empty";
      refreshing = null;
      libraryChanged.emit();
    }
  })();
  return refreshing;
}

/**
 * The YouTube video of a song, or "". Songs from before the manifest have no ID there, but their own
 * metadata file usually knows it.
 */
export async function findVideoId(track, signal) {
  if (track.youtubeId) return track.youtubeId;
  try {
    const info = await (await fetchFile(metadataPath(track), AbortSignal.any([signal, AbortSignal.timeout(8000)]))).json();
    track.youtubeId = videoIdOf(info);
    if (track.youtubeId) library.byVideoId.set(track.youtubeId, track);
  } catch (_) {} // the Worker can still search by title
  return track.youtubeId;
}

export function forgetLibrary() {
  show([]);
  library.status = "empty";
  libraryChanged.emit();
  return db.remove("kv", "library");
}

/** Playlists keep a small copy of each song, for the time before the library has loaded. */
export function trackFor(item) {
  const known = library.byPath.get(item.path);
  if (known) return known;
  const name = item.path.slice(item.path.lastIndexOf("/") + 1);
  return {
    path: item.path, name, ext: name.split(".").pop().toLowerCase(), kind: /\.(mp4|mkv|webm|mov|m4v)$/i.test(name) ? "video" : "music",
    title: item.title || name, artist: item.artist || "", album: "", duration: Number(item.duration) || 0,
    size: 0, addedAt: 0, youtubeId: "", cover: "", lufs: null, folder: "",
    missing: library.status === "ready"
  };
}
