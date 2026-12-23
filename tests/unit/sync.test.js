import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOps, enqueue, FAVORITES, QUEUE } from "../../src/services/sync-core.js";
import worker from "../../workers/index.js";
import { createD1 } from "../worker/d1.js";

const song = (path) => ({ path, title: path });
const add = (id, playlistId, ...paths) => ({ id, type: "add", playlistId, items: paths.map(song) });
const shape = (playlists) => Object.fromEntries(playlists.filter((list) => list.items.length || !list.id.startsWith("_")).map((list) => [list.id, [list.name, list.items.map((item) => item.path)]]));

test("the app and the Worker give the same result for the same changes", async () => {
  const ops = [
    { id: "1", type: "save", playlistId: "p", name: "Evening" },
    add("2", "p", "a", "b", "c", "a"),
    { id: "3", type: "order", playlistId: "p", paths: ["c", "a"] },
    { id: "4", type: "remove", playlistId: "p", paths: ["a"] },
    add("5", FAVORITES, "x"), add("6", QUEUE, "q", "r"),
    { id: "7", type: "set", playlistId: QUEUE, items: [song("z"), song("r")] },
    { id: "8", type: "save", playlistId: "gone", name: "Gone" },
    { id: "9", type: "delete", playlistId: "gone" },
    add("10", "gone", "a"), add("11", "never", "a"),
    { id: "12", type: "save", playlistId: "p", name: "Late evening" }
  ];
  const response = await worker.fetch(new Request("https://w/playlists/sync", {
    method: "POST", headers: { Authorization: "Bearer k" }, body: JSON.stringify({ ops })
  }), { DB: createD1(), API_KEY: "k" });
  const { playlists } = await response.json();
  const local = applyOps([], ops);
  assert.deepEqual(shape(local), shape(playlists));
  assert.deepEqual(shape(local).p, ["Late evening", ["c", "b"]]);
});

test("waiting changes stay on top of a newer answer from the server", () => {
  const server = [{ id: "p", name: "Evening", items: [song("a"), song("from-phone")] }];
  const [list] = applyOps(server, [add("1", "p", "b")]);
  assert.deepEqual(list.items.map((item) => item.path), ["a", "from-phone", "b"]);
  assert.equal(server[0].items.length, 2);
});

test("a full replacement drops earlier changes to that playlist only", () => {
  const save = { id: "1", type: "save", playlistId: "p", name: "P" };
  let ops = [save, add("2", "p", "a"), add("3", QUEUE, "q")];
  ops = enqueue(ops, { id: "4", type: "set", playlistId: "p", items: [] });
  assert.deepEqual(ops.map((op) => op.id), ["1", "3", "4"]);
  ops = enqueue(ops, { id: "5", type: "delete", playlistId: "p" });
  assert.deepEqual(ops.map((op) => op.id), ["3", "5"]);
});
