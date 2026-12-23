import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytes, formatTime } from "../../src/lib/format.js";
import { findLinks } from "../../src/services/links.js";
import { lineAt, parseLrc, toLines } from "../../src/services/lyrics-format.js";
import { buildLibrary, describeFile, openFolder, searchTracks, sortTracks } from "../../src/services/tracks.js";

const files = ["Hello.m4a", "rock/Song 10.m4a", "rock/Song 2.m4a", "rock/live/Set.mp4", "covers/Hello.jpg", "metadata/Hello.json", "downloads.json", "notes.txt"].map((path) => ({ path, size: 10 }));
const tracks = buildLibrary(files, [{ path: "Hello.m4a", id: "dQw4w9WgXcQ", title: "Hello", artist: "Adele", duration_seconds: 295, ingested_at: 100, loudness_lufs: -9 }]);

test("combines files with the manifest and hides Trove's own files", () => {
  assert.deepEqual(tracks.map((track) => track.path), ["Hello.m4a", "rock/Song 10.m4a", "rock/Song 2.m4a", "rock/live/Set.mp4", "notes.txt"]);
  const [hello] = tracks;
  assert.deepEqual([hello.artist, hello.duration, hello.cover, hello.youtubeId, hello.lufs], ["Adele", 295, "covers/Hello.jpg", "dQw4w9WgXcQ", -9]);
  assert.deepEqual(tracks.map((track) => track.kind), ["music", "music", "music", "video", "document"]);
});

test("reads artist, title and video ID from a file name", () => {
  assert.deepEqual(describeFile("Adele - Hello [dQw4w9WgXcQ].m4a"), { artist: "Adele", title: "Hello", youtubeId: "dQw4w9WgXcQ" });
  assert.deepEqual(describeFile("Time.m4a"), { artist: "", title: "Time", youtubeId: "" });
});

test("finds the video ID wherever a manifest row has one", () => {
  const id = (row) => buildLibrary([{ path: "Hello.m4a" }], [{ path: "Hello.m4a", ...row }])[0].youtubeId;
  assert.equal(id({ id: "", youtube_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }), "dQw4w9WgXcQ");
  assert.equal(id({ thumbnail_url: "https://i.ytimg.com/vi_webp/dQw4w9WgXcQ/max.webp" }), "dQw4w9WgXcQ");
  assert.equal(id({ id: "" }), "");
});

test("folders, sorting and search", () => {
  const { folders, files: inside } = openFolder(tracks, "rock");
  assert.deepEqual(folders.map((folder) => [folder.path, folder.count]), [["rock/live", 1]]);
  assert.deepEqual(sortTracks(inside).map((track) => track.title), ["Song 2", "Song 10"]);
  assert.deepEqual(searchTracks(tracks, "ADELE hel").map((track) => track.title), ["Hello"]);
});

test("finds links in shared text and ignores the words", () => {
  assert.deepEqual(findLinks("Listen: https://youtu.be/dQw4w9WgXcQ?si=x now, youtube.com/playlist?list=PLabc hello"),
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/playlist?list=PLabc"]);
});

test("times and sizes", () => {
  assert.deepEqual([0, 65, 3725, NaN].map(formatTime), ["0:00", "1:05", "1:02:05", "--:--"]);
  assert.deepEqual([0, 900, 3.2e6, 5e9].map(formatBytes), ["0 B", "900 B", "3.1 MB", "4.7 GB"]);
});

test("synced lyrics", () => {
  const lines = parseLrc("[ar:Someone]\n[00:10.50][00:30.5]Again\n[00:20]Middle");
  assert.deepEqual(lines.map((line) => [line.time, line.text]), [[10.5, "Again"], [20, "Middle"], [30.5, "Again"]]);
  assert.deepEqual([5, 10.5, 29, 99].map((time) => lineAt(lines, time)), [-1, 0, 1, 2]);
  assert.equal(toLines({ plainLyrics: "one\n\ntwo" }).length, 2);
});
