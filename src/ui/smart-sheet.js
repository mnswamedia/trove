import { $, el, setText } from "../lib/dom.js";
import { plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { library } from "../services/library.js";
import { songsForRules } from "../services/mixes.js";
import { isLiked, saveSmartPlaylist } from "../services/playlists.js";
import { stats } from "../services/stats.js";

const IDEAS = {
  "Liked, not played lately": { liked: true, played: "notRecent", days: 30, order: "oldest", limit: 100 },
  "Added this week": { added: 7, order: "newest", limit: 100 },
  "Most played": { played: "often", order: "plays", limit: 50 },
  "Never played": { played: "never", order: "random", limit: 50 }
};

let editing = null; // {id, name, rules}, or null for a new one
let done = () => {};
const form = $("smart-form");

const sheet = createSheet($("smart-sheet"), {
  onOpen(playlist, onDone) {
    editing = playlist || null;
    done = onDone || (() => {});
    setText($("smart-title"), editing ? "Edit smart playlist" : "New smart playlist");
    $("smart-ideas").hidden = Boolean(editing);
    fill(editing?.name || "", editing?.rules || { order: "newest", limit: 100 });
  }
});
export const openSmart = sheet.open;

function fill(name, rules) {
  form.elements.name.value = name;
  form.elements.liked.checked = Boolean(rules.liked);
  form.elements.artist.value = rules.artist || "";
  form.elements.added.value = rules.added || "";
  form.elements.played.value = rules.played ? [rules.played, rules.days].filter(Boolean).join(":") : "";
  form.elements.order.value = rules.order || "newest";
  form.elements.limit.value = rules.limit || 100;
  drawCount();
}

function read() {
  const { liked, artist, added, played, order, limit } = form.elements;
  const [kind, days] = played.value.split(":");
  return {
    ...(liked.checked && { liked: true }), ...(artist.value.trim() && { artist: artist.value.trim() }), ...(added.value && { added: Number(added.value) }),
    ...(kind && { played: kind }), ...(days && { days: Number(days) }), order: order.value, limit: Number(limit.value)
  };
}

const drawCount = () => setText($("smart-count"), `${plural(songsForRules(read(), library.tracks, { stats, isLiked }).length, "song")} right now. The list keeps itself up to date.`);

export function startSmart() {
  $("smart-ideas").append(...Object.entries(IDEAS).map(([name, rules]) =>
    el("button", { type: "button", class: "btn-tool shrink-0 rounded-xl", onclick: () => fill(name, rules) }, name)));
  form.addEventListener("input", drawCount);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = saveSmartPlaylist(form.elements.name.value, read(), editing?.id);
    sheet.close();
    done(id);
  });
}
