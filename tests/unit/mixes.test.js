import assert from "node:assert/strict";
import { test } from "node:test";
import { PlayQueue } from "../../src/player/play-queue.js";
import { artistsOf, groupSongs, moodMixes, pickSimilar, songsForRules } from "../../src/services/mixes.js";
import { applyEdits, buildLibrary } from "../../src/services/tracks.js";

const DAY = 86400000;
const now = 1000 * DAY;
const song = (path, extra) => ({ path, title: path, artist: "", album: "", genre: "", kind: "music", addedAt: 0, cover: "", ...extra });
const paths = (list) => list.map((track) => track.path);
const stats = {
  songs: new Map([["a", { plays: 5, last: now - 40 * DAY }], ["b", { plays: 1, last: now - DAY }], ["c", { plays: 9, last: now - 2 * DAY }]]),
  pairs: new Map([["a", new Map([["d", 3]])]])
};

test("smart playlists follow their rules", () => {
  const tracks = [song("a", { artist: "Adele" }), song("b", { addedAt: now - 3 * DAY }), song("c", { addedAt: now - 50 * DAY }), song("d", { addedAt: now }), song("film", { kind: "video" })];
  const run = (rules, liked = []) => paths(songsForRules(rules, tracks, { stats, now, isLiked: (path) => liked.includes(path) }));
  assert.deepEqual(run({ liked: true, played: "notRecent", days: 30, order: "oldest" }, ["a", "b"]), ["a"]);
  assert.deepEqual(run({ added: 7 }), ["d", "b"]);
  assert.deepEqual(run({ played: "often", order: "plays" }), ["c", "a"]);
  assert.deepEqual(run({ played: "never" }), ["d"]);
  assert.deepEqual(run({ artist: "ADE" }), ["a"]);
  assert.equal(run({ limit: 2 }).length, 2);
  assert.deepEqual(run({ order: "random" }), run({ order: "random" }));
});

test("splits artists, but not Tyler, The Creator", () => {
  assert.deepEqual(artistsOf({ artist: "Arijit Singh, Pritam feat. KK" }), ["Arijit Singh", "Pritam", "KK"]);
  assert.deepEqual(artistsOf({ artist: "Tyler, The Creator" }), ["Tyler, The Creator"]);
  assert.deepEqual(artistsOf({ artist: "Adele - Topic" }), ["Adele"]);
  const groups = groupSongs([song("1", { artist: "adele, KK" }), song("2", { artist: "Adele", cover: "x" })], "artist");
  assert.deepEqual(groups.map((group) => [group.key, group.tracks.length, group.cover]), [["adele", 2, "x"], ["kk", 1, ""]]);
});

test("similar songs prefer the artist and what was played together, and leave out recent ones", () => {
  const others = Array.from({ length: 200 }, (_, i) => song(`x${i}`, { artist: `Artist ${i}` }));
  const tracks = [song("a", { artist: "Adele" }), song("d"), song("same", { artist: "Adele" }), song("heard", { artist: "Adele" }), ...others];
  let found = 0;
  for (let i = 0; i < 200; i += 1) {
    const picked = paths(pickSimilar(tracks[0], tracks, { stats, now, exclude: new Set(["heard"]) }));
    assert.ok(!picked.includes("a") && !picked.includes("heard") && picked.length === 20 && new Set(picked).size === 20);
    found += picked.includes("d") + picked.includes("same");
  }
  assert.ok(found > 120, String(found)); // by pure chance it would be about 40
  assert.deepEqual(paths(pickSimilar(song("a"), [song("a"), song("b")], { exclude: new Set(["b"]) })), ["b"]); // a tiny library repeats
});

test("a list that runs out can go on", () => {
  const queue = new PlayQueue({ peek: () => null });
  queue.playFrom(["a", "b"], "b");
  assert.equal(queue.peek(), null);
  queue.extend(["c", "d"]);
  assert.deepEqual([queue.next(), queue.next(), queue.next()], ["c", "d", null]);
  assert.deepEqual(queue.recent(), ["d", "b", "c"]);
  assert.equal(queue.previous(), "c");
});

test("corrections and the trash are applied over the files", () => {
  const files = buildLibrary([{ path: "A.m4a" }, { path: "B.m4a" }, { path: "covers/A.jpg" }], [{ path: "A.m4a", title: "Old", artist: "Who" }]);
  const { tracks, trash } = applyEdits(files, [{ path: "A.m4a", title: "New", artist: "", album: "", cover_at: 7, trashed_at: null }, { path: "B.m4a", trashed_at: 5 }, { path: "gone", title: "x" }]);
  assert.deepEqual(tracks.map((track) => [track.title, track.artist, track.cover, track.search.includes("new"), track.original.title]), [["New", "Who", "own/7/A.m4a", true, "Old"]]);
  assert.deepEqual(paths(trash), ["B.m4a"]);
});

const tag = (extra) => ({ mood: ["calm"], energy: 2, good_for: [], language: "Hindi", decade: "2000s", style: ["film"], vocals: "male", version: "original", confidence: "high", ...extra });

test("smart playlists and mixes choose by tags", () => {
  const tracks = Array.from({ length: 12 }, (_, i) => song(`s${i}`));
  const tags = new Map(tracks.slice(0, 11).map((track, i) => [track.path, tag(i < 10 ? {} : { mood: ["romantic"], energy: 4, language: "Telugu" })]));
  const run = (rules) => paths(songsForRules(rules, tracks, { tags, now }));
  assert.deepEqual(run({ language: "Telugu" }), ["s10"]);
  assert.deepEqual(run({ mood: ["romantic", "sad"], energy: [4, 5] }), ["s10"]);
  assert.equal(run({ energy: [1, 3], style: "film" }).length, 10);
  assert.equal(run({}).length, 12); // untagged songs stay in lists that ask for no tags
  assert.deepEqual(moodMixes(tracks, { tags, now }).map((mix) => [mix.name, mix.tracks.length]), [["Calm", 10]]);
  assert.deepEqual(moodMixes(tracks, { tags: new Map(), now }), []);
});

test("songs of the same mood and energy follow each other", () => {
  const tracks = [song("seed"), ...Array.from({ length: 20 }, (_, i) => song(`${i % 2 ? "calm" : "loud"}${i}`, { artist: `A${i}` }))];
  const tags = new Map(tracks.map((track) => [track.path, track.path.startsWith("loud") ? tag({ mood: ["energetic"], energy: 5, language: "English" }) : tag()]));
  const next = pickSimilar(tracks[0], tracks, { tags, now, count: 10, random: () => 0.5 });
  assert.ok(next.every((track) => track.path.startsWith("calm")));
});
