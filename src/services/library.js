import { emitter } from "../lib/emitter.js";
import { api, hasWorker } from "./api.js";
import * as db from "./db.js";
import { fetchFile, listFiles } from "./files.js";
import { settings } from "./settings.js";
import { applyEdits, buildLibrary, metadataPath, videoIdOf } from "./tracks.js";

export const library = {
  tracks: [],
  byPath: new Map(),
  byVideoId: new Map(),
  trash: [],
  status: "empty", // empty | loading | ready
  error: null
};
export const libraryChanged = emitter();

let refreshing = null;

let files = []; // the songs as they are on Hugging Face
let edits = []; // what was changed in the app, see workers/routes/library.js

function show(newFiles, newEdits = edits) {
  files = newFiles;
  edits = newEdits;
  const { tracks, trash } = applyEdits(files, edits);
  library.trash = trash;
  library.tracks = tracks;
  library.byPath = new Map(tracks.map((track) => [track.path, track]));
  library.byVideoId = new Map(tracks.filter((track) => track.youtubeId).map((track) => [track.youtubeId, track]));
}

const save = () => db.put("kv", { source: settings.workerUrl, tracks: files, edits }, "library").catch(() => {});

/** Every change is confirmed by the Worker first, and its answer holds all changes. */
async function change(path, options) {
  if (!hasWorker()) throw new Error("Add your API key in Settings first.");
  const answer = await api(path, options);
  show(files, answer.edits);
  save();
  libraryChanged.emit();
}

export const setOwnCover = (track, image) => change("/library/cover", { method: "PUT", body: { path: track.path, image }, timeout: 45000 });

const AT_ONCE = 500; // the Worker takes no more
async function inParts(list, send) {
  for (let start = 0; start < list.length; start += AT_ONCE) await send(list.slice(start, start + AT_ONCE));
}
const pathsOf = (tracks) => tracks.map((track) => track.path);
/** `songs` are {path, title, artist, album}. An empty value brings back the original. */
export const editTracks = (songs) => inParts(songs, (part) => change("/library/edit", { method: "PUT", body: { songs: part } }));
export const moveToTrash = (tracks) => inParts(tracks, (part) => change("/library/trash", { body: { paths: pathsOf(part) } }));
export const restoreFromTrash = (tracks) => inParts(tracks, (part) => change("/library/restore", { body: { paths: pathsOf(part) } }));

/** Deletes songs in the trash from Hugging Face. A cover that another song also uses stays. */
export async function deleteForever(tracks) {
  const going = new Set(tracks.map((track) => track.path));
  const staying = files.filter((track) => !going.has(track.path));
  const used = new Set(staying.flatMap((track) => [track.cover, metadataPath(track)]));
  const list = tracks.map((track) => ({
    path: track.path, extras: [track.original?.cover, metadataPath(track)].filter((path) => path && !used.has(path))
  }));
  for (let start = 0; start < list.length; start += 100) {
    const songs = list.slice(start, start + 100);
    await change("/library/purge", { body: { songs }, timeout: 60000 });
    const gone = new Set(songs.map((song) => song.path));
    show(files.filter((track) => !gone.has(track.path)));
    save();
    libraryChanged.emit();
  }
}

/** Shows the copy from the last visit straight away. */
export async function loadSavedLibrary() {
  const saved = await db.get("kv", "library").catch(() => null);
  if (saved?.source !== settings.workerUrl || !saved.tracks?.length) return;
  show(saved.tracks, saved.edits || []);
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
      const [list, manifest, changes] = await Promise.all([listFiles(), readManifest(), api("/library/edits")]);
      if (source !== settings.workerUrl) return;
      show(buildLibrary(list, manifest), changes.edits);
      save();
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
  show([], []);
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
    title: item.title || name, artist: item.artist || "", album: "", genre: "", duration: Number(item.duration) || 0,
    size: 0, addedAt: 0, youtubeId: "", cover: "", lufs: null, folder: "",
    missing: library.status === "ready"
  };
}
