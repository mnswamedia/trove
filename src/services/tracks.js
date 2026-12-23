/** Builds the track objects the whole app uses. No browser APIs here, so it is easy to test. */

const KINDS = {
  music: "mp3 wav m4a aac flac ogg opus wma alac aiff mid midi",
  video: "mp4 mkv webm avi mov flv wmv m4v ts 3gp ogv",
  image: "jpg jpeg png gif webp avif svg bmp",
  document: "txt md json jsonl csv log pdf xml yaml yml srt vtt lrc"
};
const KIND_BY_EXT = new Map(Object.entries(KINDS).flatMap(([kind, list]) => list.split(" ").map((ext) => [ext, kind])));

/** Files Trove writes for itself: covers, metadata, reports and backups. */
const INTERNAL = /^(?:covers|metadata|ingests|backups|\.git)\/|^(?:downloads\.json|all_songs\.txt|\.gitattributes|\.trove_status\.json)$/;

export const isPlayable = (track) => track?.kind === "music" || track?.kind === "video";

const stemOf = (name) => name.replace(/\.[^.]+$/, "");

/** The video ID in a YouTube address, or in the address of a YouTube thumbnail. */
const videoIdIn = (url) => String(url || "").match(/(?:[?&]v=|youtu\.be\/|\/(?:vi|vi_webp|shorts|embed)\/)([A-Za-z0-9_-]{11})/)?.[1] || "";

/** Works for a row of downloads.json and for a song's own metadata file. */
export const videoIdOf = (info) =>
  (/^[A-Za-z0-9_-]{11}$/.test(info?.id) ? info.id : "") || videoIdIn(info?.youtube_url || info?.webpage_url) || videoIdIn(info?.thumbnail_url || info?.thumbnail);

/** The file with everything yt-dlp knew about a song. */
export const metadataPath = (track) => `metadata/${stemOf(track.name)}.json`;

/** "Artist - Title [dQw4w9WgXcQ].m4a" is the best we have for files without metadata. */
export function describeFile(name) {
  let title = stemOf(name);
  const inBrackets = title.match(/\s*\[([A-Za-z0-9_-]{11})\]\s*$/);
  const youtubeId = inBrackets && !/^[A-Za-z]?[a-z]+$/.test(inBrackets[1]) ? inBrackets[1] : ""; // "[Traditional]" is a word
  if (youtubeId) title = title.slice(0, inBrackets.index);
  title = title.replace(/_/g, " ").trim();
  const dash = title.indexOf(" - ");
  return dash > 0
    ? { artist: title.slice(0, dash).trim(), title: title.slice(dash + 3).trim(), youtubeId }
    : { artist: "", title: title || name, youtubeId };
}

export function buildTrack(file, row, coverPaths = new Set()) {
  const { path } = file;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const kind = KIND_BY_EXT.get(ext) || "other";
  const playable = kind === "music" || kind === "video";
  const guess = playable ? describeFile(name) : { title: name, artist: "", youtubeId: "" };
  const cover = row?.cover_path || `covers/${stemOf(name)}.jpg`;
  const title = row?.title || guess.title;
  const artist = row?.title ? row.artist || "" : guess.artist;
  return withSearch({
    path, name, ext, kind, title, artist,
    folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    album: row?.album || "",
    genre: row?.genre || "",
    duration: Number(row?.duration_seconds) || 0,
    size: file.size || Number(row?.size_bytes) || 0,
    addedAt: Number(row?.ingested_at) * 1000 || Date.parse(file.mtime || file.uploadedAt || "") || 0,
    youtubeId: videoIdOf(row) || guess.youtubeId,
    cover: playable && coverPaths.has(cover) ? cover : "",
    lufs: typeof row?.loudness_lufs === "number" ? row.loudness_lufs : null
  });
}

const withSearch = (track) => ({ ...track, search: `${track.title} ${track.artist} ${track.album} ${track.name}`.toLowerCase() });

/** Own covers live in the Worker's database. The number makes a new picture a new address. */
export const OWN_COVER = "own/";

/** Applies the corrections made in the app. Returns the library and the trash separately. */
export function applyEdits(tracks, edits) {
  const byPath = new Map(edits.map((edit) => [edit.path, edit]));
  const result = { tracks: [], trash: [] };
  for (const original of tracks) {
    const edit = byPath.get(original.path);
    if (!edit) {
      result.tracks.push(original);
      continue;
    }
    const { title, artist, album, cover_at: coverAt, trashed_at: trashedAt } = edit;
    const track = withSearch({
      ...original, title: title || original.title, artist: artist || original.artist, album: album || original.album,
      cover: coverAt ? `${OWN_COVER}${coverAt}/${original.path}` : original.cover, original
    });
    if (trashedAt) result.trash.push({ ...track, trashedAt });
    else result.tracks.push(track);
  }
  result.trash.sort((a, b) => b.trashedAt - a.trashedAt);
  return result;
}

/** Combines the file list (what exists) with the manifest (what we know about it). */
export function buildLibrary(files, manifest) {
  const rows = new Map((Array.isArray(manifest) ? manifest : manifest?.downloads || []).map((row) => [row.path || row.filename, row]));
  const coverPaths = new Set(files.map((file) => file.path).filter((path) => path.startsWith("covers/")));
  return files.filter((file) => !INTERNAL.test(file.path)).map((file) => buildTrack(file, rows.get(file.path), coverPaths));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const COMPARE = {
  name: (a, b) => collator.compare(a.title, b.title),
  size: (a, b) => a.size - b.size,
  date: (a, b) => a.addedAt - b.addedAt
};

export function sortTracks(tracks, by = "name", order = "asc") {
  const compare = COMPARE[by] || COMPARE.name;
  const sign = order === "desc" ? -1 : 1;
  return [...tracks].sort((a, b) => sign * compare(a, b) || collator.compare(a.title, b.title));
}

/** Every word of the query has to appear somewhere in the title, artist, album or file name. */
export function searchTracks(tracks, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? tracks.filter((track) => words.every((word) => track.search.includes(word))) : tracks;
}

/** The folders and files directly inside `folder`. */
export function openFolder(tracks, folder) {
  const prefix = folder ? `${folder}/` : "";
  const folders = new Map();
  const files = [];
  for (const track of tracks) {
    if (track.folder === folder) files.push(track);
    else if (track.path.startsWith(prefix)) {
      const name = track.path.slice(prefix.length).split("/", 1)[0];
      const entry = folders.get(name) || { isFolder: true, path: prefix + name, title: name, count: 0, size: 0 };
      entry.count += 1;
      entry.size += track.size;
      folders.set(name, entry);
    }
  }
  return { folders: [...folders.values()].sort((a, b) => collator.compare(a.title, b.title)), files };
}
