/**
 * Changes to songs, kept apart from the files on Hugging Face so that all of them can be undone.
 *
 * GET  /library/edits                                  Corrected details, own covers and the trash.
 * PUT  /library/edit     {songs: [{path, title, artist, album}]}  An empty value brings back the original. One song
 *                                                      can also be sent without the list.
 * PUT  /library/cover    {path, image}                 A small JPEG as base64, or "" for the original.
 * GET  /library/cover?path=                            That picture.
 * POST /library/trash    {paths}
 * POST /library/restore  {paths}
 * POST /library/purge    {songs: [{path, extras}]}     Deletes files on Hugging Face for good. Only for songs in
 *                                                      the trash. `extras` are the cover and metadata.
 */
import { corsHeaders, HttpError, jsonResponse, readJson, str } from "../common.js";
import { deleteFiles } from "./files.js";

const MAX_COVER = 400_000; // characters of base64, about 300 KB
const MAX_PATHS = 500;

const cleanPath = (value) => {
  const path = str(value, 1000);
  if (!path) throw new HttpError(400, "Missing 'path'.");
  return path;
};
const cleanPaths = (list) => {
  if (!Array.isArray(list) || !list.length || list.length > MAX_PATHS) throw new HttpError(400, `Send 1 to ${MAX_PATHS} songs.`);
  return list.map(cleanPath);
};

async function edits(db) {
  const { results } = await db.prepare(`
    SELECT path, title, artist, album, cover_at, trashed_at FROM track_edits
    WHERE trashed_at IS NOT NULL OR cover_at IS NOT NULL OR title <> '' OR artist <> '' OR album <> ''
  `).all();
  return jsonResponse({ success: true, edits: results });
}

async function saveEdits(db, songs) {
  const paths = cleanPaths(Array.isArray(songs) ? songs.map((song) => song?.path) : null);
  const rows = songs.map((song, i) => ({ path: paths[i], title: str(song.title), artist: str(song.artist), album: str(song.album) }));
  await db.prepare(`
    INSERT INTO track_edits (path, title, artist, album, updated_at)
    SELECT value ->> 'path', value ->> 'title', value ->> 'artist', value ->> 'album', ?2 FROM json_each(?1) WHERE true
    ON CONFLICT(path) DO UPDATE SET title = excluded.title, artist = excluded.artist, album = excluded.album, updated_at = ?2
  `).bind(JSON.stringify(rows), Date.now()).run();
}

async function saveCover(db, body) {
  const path = cleanPath(body.path);
  const image = String(body.image || "");
  if (image.length > MAX_COVER) throw new HttpError(413, "This picture is too large.");
  if (image && !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(image)) throw new HttpError(400, "The cover has to be a JPEG.");
  const now = Date.now();
  await db.batch([
    image ? db.prepare("INSERT INTO track_covers (path, image) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET image = ?2").bind(path, image)
      : db.prepare("DELETE FROM track_covers WHERE path = ?").bind(path),
    db.prepare(`
      INSERT INTO track_edits (path, cover_at, updated_at) VALUES (?1, ?2, ?3)
      ON CONFLICT(path) DO UPDATE SET cover_at = ?2, updated_at = ?3
    `).bind(path, image ? now : null, now)
  ]);
  return edits(db);
}

async function cover(db, path) {
  const row = await db.prepare("SELECT image FROM track_covers WHERE path = ?").bind(cleanPath(path)).first();
  if (!row) throw new HttpError(404, "This song has no cover of its own.");
  const bytes = Uint8Array.from(atob(row.image), (char) => char.charCodeAt(0));
  return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", ...corsHeaders() } });
}

const setTrashed = (db, paths, at) => db.prepare(`
  INSERT INTO track_edits (path, trashed_at, updated_at) SELECT value, ?2, ?3 FROM json_each(?1) WHERE true
  ON CONFLICT(path) DO UPDATE SET trashed_at = ?2, updated_at = ?3
`).bind(JSON.stringify(paths), at, Date.now()).run();

async function purge(env, songs) {
  const db = env.DB;
  const paths = cleanPaths(Array.isArray(songs) ? songs.map((song) => song?.path) : null);
  const { results } = await db.prepare("SELECT path FROM track_edits WHERE trashed_at IS NOT NULL AND path IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(paths)).all();
  if (results.length !== new Set(paths).size) throw new HttpError(409, "Only songs in the trash can be deleted for good.");
  const extras = songs.flatMap((song) => (Array.isArray(song.extras) ? song.extras : [])).map(String)
    .filter((path) => /^(?:covers|metadata)\/[^/]/.test(path));
  const gone = await deleteFiles(env, paths, extras);
  const list = JSON.stringify(gone);
  // The rows stay, because the next download has to forget these songs in its own list (see handleRunnerToken).
  await db.batch([
    db.prepare(`
      UPDATE track_edits SET title = '', artist = '', album = '', cover_at = NULL, trashed_at = NULL, purged_at = ?2, updated_at = ?2
      WHERE path IN (SELECT value FROM json_each(?1))
    `).bind(list, Date.now()),
    ...["track_covers", "track_metrics", "track_tags"].map((table) => db.prepare(`DELETE FROM ${table} WHERE path IN (SELECT value FROM json_each(?))`).bind(list))
  ]);
  if (gone.length < new Set(paths).size) throw new HttpError(502, "Hugging Face could not delete some of the songs. Try again.");
  return edits(db);
}

/** Songs that were deleted for good, for the downloader. */
export async function purgedSongs(db) {
  const { results } = await db.prepare("SELECT path, purged_at FROM track_edits WHERE purged_at IS NOT NULL").all();
  return results.map((row) => ({ path: row.path, at: Math.floor(row.purged_at / 1000) }));
}

export async function handleLibrary(request, env, url) {
  const db = env.DB;
  const action = `${request.method} ${url.pathname.slice("/library/".length)}`;
  if (action === "GET edits") return edits(db);
  if (action === "GET cover") return cover(db, url.searchParams.get("path"));
  if (action === "PUT cover") return saveCover(db, await readJson(request));
  if (action === "PUT edit") {
    const body = await readJson(request);
    await saveEdits(db, body.songs ?? [body]);
    return edits(db);
  }
  if (action === "POST trash" || action === "POST restore") {
    await setTrashed(db, cleanPaths((await readJson(request)).paths), action === "POST trash" ? Date.now() : null);
    return edits(db);
  }
  if (action === "POST purge") return purge(env, (await readJson(request)).songs);
  throw new HttpError(404, "Unknown library route.");
}
