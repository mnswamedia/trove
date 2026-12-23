/** The rules for playlist changes. They match workers/routes/playlists.js, so both sides agree. */

export const QUEUE = "_queue";
export const FAVORITES = "_favorites";
const BUILT_IN = { [QUEUE]: "Queue", [FAVORITES]: "Liked Songs" };

export function applyOps(playlists, ops) {
  const byId = new Map(playlists.map((playlist) => [playlist.id, playlist]));
  for (const op of ops) {
    const id = op.playlistId;
    const list = byId.get(id) || (BUILT_IN[id] && { id, name: BUILT_IN[id], items: [] });
    if (op.type === "save") byId.set(id, { items: [], ...list, id, name: op.name, ...(op.rules && { rules: op.rules }) });
    else if (op.type === "delete") byId.delete(id);
    else if (list) byId.set(id, { ...list, items: changeItems(list.items, op) });
  }
  return [...byId.values()];
}

function changeItems(items, op) {
  switch (op.type) {
    case "add": return unique([...items, ...op.items]);
    case "set": return unique(op.items);
    case "remove": {
      const gone = new Set(op.paths);
      return items.filter((item) => !gone.has(item.path));
    }
    case "order": {
      const place = new Map(op.paths.map((path, index) => [path, index]));
      const rank = (item) => place.get(item.path) ?? Infinity;
      return items.map((item, index) => [item, index])
        .sort(([a, i], [b, j]) => (rank(a) === rank(b) ? i - j : rank(a) - rank(b)))
        .map(([item]) => item);
    }
    default: return items;
  }
}

function unique(items) {
  const seen = new Set();
  return items.filter((item) => !seen.has(item.path) && seen.add(item.path));
}

/** Adds a change to the waiting list. A full replacement makes earlier changes to the same list pointless. */
export function enqueue(ops, op) {
  const kept = op.type === "set" || op.type === "delete"
    ? ops.filter((other) => other.playlistId !== op.playlistId || (op.type === "set" && other.type === "save"))
    : ops;
  return [...kept, op];
}
