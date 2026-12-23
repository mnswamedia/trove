import assert from "node:assert/strict";
import { test } from "node:test";
import { PlayQueue } from "../../src/player/play-queue.js";

const songs = ["a", "b", "c", "d"];

function make(queued = []) {
  const upNext = [...queued];
  const queue = new PlayQueue({ peek: () => upNext[0] || null, take: () => upNext.shift(), putBack: (path) => upNext.unshift(path) }, () => 0);
  return { queue, upNext };
}

test("plays the list in order and stops at the end", () => {
  const { queue } = make();
  queue.playFrom(songs, "b");
  assert.deepEqual([queue.next(), queue.next(), queue.next()], ["c", "d", null]);
});

test("queued songs play first, then the list continues where it was", () => {
  const { queue, upNext } = make(["x", "y"]);
  queue.playFrom(songs, "a");
  assert.equal(queue.peek(), "x");
  assert.deepEqual([queue.next(), queue.next(), queue.next()], ["x", "y", "b"]);
  assert.equal(queue.previous(), "y");
  assert.equal(queue.previous(), "x");
  assert.deepEqual(upNext, ["y"]);
  assert.deepEqual([queue.next(), queue.next()], ["y", "b"]);
});

test("shuffle plays every song once and Previous goes back the same way", () => {
  const { queue } = make();
  queue.playFrom(songs, "b");
  queue.setShuffle(true);
  const played = ["b", queue.next(), queue.next(), queue.next()];
  assert.deepEqual([...played].sort(), songs);
  assert.equal(queue.next(), null);
  assert.equal(queue.previous(), played[2]);
  assert.equal(queue.previous(), played[1]);
  queue.setShuffle(false);
  assert.equal(queue.next(), songs[songs.indexOf(played[1]) + 1] ?? null);
});

test("repeat one applies when a song ends, not when Next is pressed", () => {
  const { queue } = make();
  queue.playFrom(songs, "a");
  queue.repeat = "one";
  assert.equal(queue.next({ ended: true }), "a");
  assert.equal(queue.next(), "b");
});

test("repeat all starts again", () => {
  const { queue } = make();
  queue.playFrom(songs, "d");
  queue.repeat = "all";
  assert.equal(queue.next(), "a");
});

test("saves and restores", () => {
  const { queue } = make();
  queue.playFrom(songs, "c");
  const other = make().queue;
  other.restore(JSON.parse(JSON.stringify(queue.save())));
  assert.equal(other.next(), "d");
  other.restore({ current: "z", list: ["z"] }); // damaged
  assert.equal(other.current, "d");
});
