import { artistsOf } from "./mixes.js";

/**
 * Finds songs that are in the library twice, for example as the official video and as a lyric video.
 * Two songs match if they have the same title once the extras are gone, the same version, a common
 * artist and nearly the same length. It only suggests: the user decides. No browser code.
 */
const SECONDS_APART = 5;

/** Words for a different recording, which is never a duplicate of the plain song. */
const VERSION = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[
  "remix", "mix", "live", "cover", "acoustic", "instrumental", "karaoke", "slowed", "reverb", "sped up", "lo-?fi", "8d", "unplugged", "reprise", "mashup",
  "edit", "extended", "demo", "nightcore", "female", "male", "duet", "piano", "orchestral", "flute", "sad", "taylor['’]?s version", "(?:part|pt\\.?|vol\\.?) ?(?:\\d+|i+)",
  "hindi", "tamil", "telugu", "kannada", "malayalam", "punjabi", "marathi", "bengali", "english", "spanish", "french", "japanese", "korean"
].join("|")})(?![\\p{L}\\p{N}])`, "gu");
const EXTRAS = /(?<![\p{L}\p{N}])(?:official|lyrics?|lyrical|audio|video|music|song|full|hd|hq|uhd|4k|8k|1080p|720p|visuali[sz]er|remaster(?:ed)?|mv|m\/v|explicit|with|color coded|version|\d{4})(?![\p{L}\p{N}])/gu;

const simplify = (text) => (text || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
const words = (text) => text.replace(/['’`]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

/** "Adele - Hello (Official Video)" -> {title: "hello", version: ""} */
export function describe(track, artistNames = new Set()) {
  const full = simplify(track.title);
  const version = [...new Set(full.match(VERSION))].map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).sort().join(" ");
  const plain = full.replace(/[([{][^)\]}]*[)\]}]/g, " ").replace(/\s(?:feat\.?|ft\.?|featuring)\s.*$/, "");
  const isArtist = (text) => artistsOf({ artist: text }).every((name) => artistNames.has(words(name)));
  // "Artist - Title | Film | Singer": the first section without the artist. Two unknown names stay together.
  const sections = (words(plain) ? plain : full).split(/\s*[|•]\s*/)
    .map((section) => section.split(/\s+[-–—:~]+\s+/).filter((part) => words(part) && !isArtist(part)).map((part) => words(part.replace(EXTRAS, " "))).filter(Boolean).join(" "));
  return { title: sections.find(Boolean) || words(plain) || words(full), version };
}

function shareArtist(a, b) {
  if (!a.names.length || !b.names.length) return true;
  const mentions = (one, other) => one.names.some((name) => ` ${other.text} `.includes(` ${name} `));
  return mentions(a, b) || mentions(b, a);
}

const same = (a, b) => (a.track.youtubeId && a.track.youtubeId === b.track.youtubeId) ||
  (a.track.duration > 0 && b.track.duration > 0 && Math.abs(a.track.duration - b.track.duration) <= SECONDS_APART && shareArtist(a, b));

/** Changes only if the group changes, so "Not duplicates" can be remembered. */
export const groupKey = (tracks) => tracks.map((track) => track.path).sort().join("\n");

const namesIn = (tracks) => new Set(tracks.flatMap(artistsOf).map((name) => words(simplify(name))));
const entryOf = (track) => ({
  track, names: artistsOf(track).map((name) => words(simplify(name))).filter(Boolean), text: words(simplify(`${track.artist} ${track.title} ${track.name}`))
});

/** Returns a function that finds a YouTube video, {id, title, channel, seconds}, among these songs. */
export function songFinder(tracks) {
  const playable = tracks.filter((track) => track.kind === "music" || track.kind === "video");
  const artistNames = namesIn(playable);
  const byId = new Map(playable.filter((track) => track.youtubeId).map((track) => [track.youtubeId, track]));
  const byTitle = new Map();
  const keyOf = (track) => { const { title, version } = describe(track, artistNames); return title && `${version} ${title}`; };
  for (const track of playable) {
    const key = keyOf(track);
    if (key) byTitle.set(key, [...(byTitle.get(key) || []), entryOf(track)]);
  }
  return ({ id, title, channel, seconds }) => {
    if (byId.has(id)) return byId.get(id);
    const video = { title, name: title, artist: channel, duration: seconds, youtubeId: id };
    const entry = entryOf(video);
    return byTitle.get(keyOf(video))?.find((other) => same(entry, other))?.track;
  };
}

export function findDuplicates(tracks) {
  const playable = tracks.filter((track) => track.kind === "music" || track.kind === "video");
  const artistNames = namesIn(playable);
  const buckets = new Map();
  const put = (key, entry) => buckets.set(key, [...(buckets.get(key) || []), entry]);
  for (const track of playable) {
    const { title, version } = describe(track, artistNames);
    const entry = entryOf(track);
    if (title) put(`${track.kind} ${version} ${title}`, entry);
    if (track.youtubeId) put(`${track.kind} id ${track.youtubeId}`, entry);
  }
  const groups = new Map();
  for (const bucket of buckets.values()) {
    const left = [...bucket];
    while (left.length > 1) {
      const first = left.shift();
      const group = [first];
      for (const entry of [...left]) {
        if (!same(first, entry)) continue;
        group.push(entry);
        left.splice(left.indexOf(entry), 1);
      }
      const found = group.map((entry) => entry.track);
      if (found.length > 1) groups.set(groupKey(found), found);
    }
  }
  const taken = new Set(); // a song shows in one group only
  return [...groups.values()].sort((a, b) => b.length - a.length).filter((group) => {
    if (group.some((track) => taken.has(track.path))) return false;
    for (const track of group) taken.add(track.path);
    return true;
  });
}

/** The copy to keep: the one that is used, then the better file. */
export function suggest(group, { plays = () => 0, lists = () => 0 } = {}) {
  const score = (track) => [lists(track) > 0, plays(track), Boolean(track.cover), !/lyric/i.test(track.title), track.size].map(Number);
  return [...group].sort((a, b) => {
    const [one, two] = [score(a), score(b)];
    const index = one.findIndex((value, i) => value !== two[i]);
    return index < 0 ? 0 : two[index] - one[index];
  })[0];
}
