import assert from "node:assert/strict";
import { test } from "node:test";
import { findDuplicates, suggest } from "../../src/services/duplicates.js";

const song = (title, artist, duration, extra) => ({ path: `${title} ${artist}`, name: title, title, artist, album: "", duration, kind: "music", youtubeId: "", cover: "", size: 1, ...extra });
const found = (...tracks) => findDuplicates(tracks).map((group) => group.map((track) => track.title));

test("finds the same song under different titles", () => {
  assert.deepEqual(found(song("Hello", "Adele", 295), song("Adele - Hello (Official Music Video)", "AdeleVEVO", 297), song("Time", "Adele", 295)), [["Hello", "Adele - Hello (Official Music Video)"]]);
  assert.equal(found(song("Kesariya | Brahmastra | Lyrical", "Arijit Singh", 268), song("Kesariya", "Arijit Singh, Pritam", 268)).length, 1);
  assert.equal(found(song("तुम ही हो", "Arijit Singh", 260), song("तुम ही हो (Lyrics)", "Arijit Singh", 262)).length, 1);
  assert.equal(found(song("One", "X", 100, { youtubeId: "video000001" }), song("Other", "Y", 200, { youtubeId: "video000001" })).length, 1);
});

test("other recordings and other songs are not duplicates", () => {
  const hello = song("Hello", "Adele", 295);
  for (const other of [
    song("Hello (Live at the BBC)", "Adele", 295), song("Hello (Remix)", "Adele", 295), song("Hello (Hindi)", "Adele", 295), song("Hello", "Adele", 310), song("Hello", "Lionel Richie", 295),
    song("Hello", "Adele", 295, { path: "Hello.mp4", kind: "video" }), song("Hello", "Adele", 0, { path: "unknown length" })
  ]) assert.deepEqual(found(hello, other), [], other.title);
  assert.deepEqual(found(song("Part 1", "A", 100), song("Part 2", "A", 100)), []);
  assert.deepEqual(found(song("Singh & Pritam - Kesariya", "Label", 200), song("Singh & Pritam - Deva Deva", "Label", 201)), []);
  assert.deepEqual(found(song("तुम", "A", 100), song("ताम", "A", 100)), []);
});

test("suggests the copy that is used, then the better file", () => {
  const [a, b, c] = [song("a", "", 1, { size: 9 }), song("b", "", 1), song("c", "", 1)];
  assert.equal(suggest([b, a]), a);
  assert.equal(suggest([a, b, c], { plays: (track) => (track === b ? 3 : 0) }), b);
  assert.equal(suggest([a, b, c], { plays: (track) => (track === b ? 3 : 0), lists: (track) => (track === c ? 1 : 0) }), c);
});
