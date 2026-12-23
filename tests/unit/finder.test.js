import assert from "node:assert/strict";
import { test } from "node:test";
import { songFinder } from "../../src/services/duplicates.js";
import { playlistQuery, rankPlaylists } from "../../src/services/finder.js";

test("turns tags into words for YouTube", () => {
  assert.equal(playlistQuery({ language: "Punjabi", good_for: "party" }, "", true, 2026), "latest Punjabi party songs 2026 playlist");
  assert.equal(playlistQuery({ language: "Hindi", decade: "1990s" }, "", true, 2026), "1990s Hindi songs playlist");
  assert.equal(playlistQuery({}, "Arijit Singh unplugged songs", false, 2026), "Arijit Singh unplugged songs playlist");
});

test("playlists that are kept up to date come first", () => {
  const now = Date.parse("2026-12-01");
  const list = (id, days) => ({ id, updatedAt: now - days * 86400000 });
  const order = (latest) => rankPlaylists([list("old", 900), list("a", 200), list("b", 200), list("c", 200), list("new", 3)], latest, now).map((item) => item.id).join(" ");
  assert.equal(order(false), "new a b old c");
  assert.equal(order(true), "new a b c old");
});

test("finds a YouTube video in the library by its ID, or by title, artist and length", () => {
  const song = (path, extra) => ({ path, name: path, title: path, artist: "", duration: 200, kind: "music", youtubeId: "", ...extra });
  const hello = song("Hello", { artist: "Adele", youtubeId: "video000001" });
  const find = songFinder([hello, song("Kesariya", { artist: "Arijit Singh, Pritam" })]);
  assert.equal(find({ id: "video000001", title: "Other", channel: "x", seconds: 9 }), hello);
  assert.equal(find({ id: "video000002", title: "Adele - Hello (Official Music Video)", channel: "AdeleVEVO", seconds: 203 }), hello);
  assert.equal(find({ id: "video000003", title: "Kesariya - Brahmastra | Arijit Singh", channel: "Sony Music India", seconds: 200 }), undefined); // too unsure
  assert.equal(find({ id: "video000004", title: "Adele - Hello (Live)", channel: "AdeleVEVO", seconds: 200 }), undefined);
  assert.equal(find({ id: "video000005", title: "Hello", channel: "Lionel Richie", seconds: 200 }), undefined);
});
