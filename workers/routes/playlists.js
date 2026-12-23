/**
 * Playlists, liked songs and the queue.
 *
 * GET  /playlists       Everything the user has.
 * POST /playlists/sync  Apply a list of small changes, then return everything.
 *
 * Clients send changes ("add these songs"), never whole lists, so two devices or an ingest run can
 * edit the same playlist without undoing each other. Each change has an ID and is applied once,
 * however often it is sent.
 */
import { HttpError, jsonResponse, readJson, str } from "../common.js";

export const QUEUE_ID = "_queue";
export const FAVORITES_ID = "_favorites";
const BUILT_IN = { [QUEUE_ID]: "Queue", [FAVORITES_ID]: "Liked Songs" };
const MAX_OPS = 200;
const EXISTS = "EXISTS (SELECT 1 FROM playlists WHERE id = ?1 AND deleted_at IS NULL)";

function cleanItems(items) {
  if (!Array.isArray(items)) throw new HttpError(400, "'items' must be a list.");
  return items.map((item) => ({ ...item, path: str(item?.path, 1000) })).filter((item) => item.path);
}

/** Append songs, ignoring ones already in the playlist and playlists that were deleted. */
export function addItems(db, playlistId, items) {
  return db.prepare(`
    INSERT OR IGNORE INTO playlist_items (playlist_id, path, position, data_json)
    SELECT ?1, json_extract(value, '$.path'),
           key + 1 + (SELECT COALESCE(MAX(position), -1) FROM playlist_items WHERE playlist_id = ?1),
           value
    FROM json_each(?2) WHERE ${EXISTS}
  `).bind(playlistId, JSON.stringify(cleanItems(items)));
}

export function createPlaylist(db, id, name, now) {
  return db.prepare("INSERT OR IGNORE INTO playlists (id, name, updated_at) VALUES (?, ?, ?)").bind(id, name, now);
}

/** The rules of a smart playlist. Only the app reads them (src/services/mixes.js). */
function cleanRules(rules) {
  if (!rules || typeof rules !== "object") return null;
  const text = JSON.stringify(rules);
  if (text.length > 2000) throw new HttpError(400, "These rules are too long.");
  return text;
}

function statementsFor(db, op, now) {
  const id = str(op.playlistId, 100);
  if (!id) throw new HttpError(400, "Each change needs a 'playlistId'.");
  const builtIn = BUILT_IN[id] ? [createPlaylist(db, id, BUILT_IN[id], now)] : [];
  const clear = db.prepare("DELETE FROM playlist_items WHERE playlist_id = ?").bind(id);
  const paths = () => JSON.stringify((op.paths || []).map(String));

  switch (op.type) {
    case "save":
      return [db.prepare(`
        INSERT INTO playlists (id, name, updated_at, rules_json) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(id) DO UPDATE SET name = ?2, updated_at = ?3, rules_json = COALESCE(?4, rules_json) WHERE deleted_at IS NULL
      `).bind(id, str(op.name, 200) || "Untitled", now, cleanRules(op.rules))];
    case "delete":
      return [db.prepare("UPDATE playlists SET deleted_at = ? WHERE id = ?").bind(now, id), clear];
    case "add":
      return [...builtIn, addItems(db, id, op.items)];
    case "remove":
      return [db.prepare(`
        DELETE FROM playlist_items WHERE playlist_id = ? AND path IN (SELECT value FROM json_each(?))
      `).bind(id, paths())];
    case "order": // songs this device did not know about stay at the end
      return [db.prepare(`
        UPDATE playlist_items
        SET position = COALESCE((SELECT key FROM json_each(?2) WHERE value = playlist_items.path), 1000000 + position)
        WHERE playlist_id = ?1
      `).bind(id, paths())];
    case "set":
      return [...builtIn, clear, addItems(db, id, op.items)];
    default:
      throw new HttpError(400, `Unknown change type '${str(op.type, 40)}'.`);
  }
}

async function applyOps(db, ops) {
  if (!Array.isArray(ops) || ops.length > MAX_OPS) throw new HttpError(400, `Send a list of up to ${MAX_OPS} changes.`);
  if (ops.some((op) => !op?.id)) throw new HttpError(400, "Each change needs an 'id'.");
  if (!ops.length) return;

  const { results } = await db.prepare("SELECT id FROM sync_ops WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ops.map((op) => String(op.id)))).all();
  const applied = new Set(results.map((row) => row.id));
  const now = Date.now();
  const statements = [];
  for (const op of ops) {
    if (applied.has(String(op.id))) continue;
    applied.add(String(op.id));
    statements.push(
      db.prepare("INSERT INTO sync_ops (id, applied_at) VALUES (?, ?)").bind(String(op.id), now),
      ...statementsFor(db, op, now)
    );
  }
  if (statements.length) await db.batch(statements); // all or nothing
}

async function snapshot(db) {
  const [playlists, items] = await db.batch([
    db.prepare("SELECT id, name, updated_at, rules_json FROM playlists WHERE deleted_at IS NULL ORDER BY updated_at DESC"),
    db.prepare("SELECT playlist_id, path, data_json FROM playlist_items ORDER BY playlist_id, position")
  ]);
  const byId = new Map(playlists.results.map((p) => [p.id, {
    id: p.id, name: p.name, updatedAt: p.updated_at, items: [], ...(p.rules_json && { rules: JSON.parse(p.rules_json) })
  }]));
  for (const row of items.results) {
    byId.get(row.playlist_id)?.items.push({ ...JSON.parse(row.data_json), path: row.path });
  }
  return jsonResponse({ success: true, playlists: [...byId.values()] });
}

export async function handlePlaylists(request, env, url) {
  if (request.method === "POST" && url.pathname === "/playlists/sync") {
    await applyOps(env.DB, (await readJson(request)).ops);
    return snapshot(env.DB);
  }
  if (request.method === "GET" && url.pathname === "/playlists") return snapshot(env.DB);
  throw new HttpError(404, "Unknown playlists route.");
}
