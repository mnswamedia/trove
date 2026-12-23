import { $, el, setText } from "../lib/dom.js";
import { plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { library } from "../services/library.js";
import { songsForRules } from "../services/mixes.js";
import { isLiked, saveSmartPlaylist } from "../services/playlists.js";
import { stats } from "../services/stats.js";
import { trusted } from "../services/tags.js";
import { TAG_FIELDS } from "../../workers/tags.js";
import { tagText } from "./tags-sheet.js";

const IDEAS = {
  "Liked, not played lately": { liked: true, played: "notRecent", days: 30, order: "oldest", limit: 100 },
  "Added this week": { added: 7, order: "newest", limit: 100 },
  "Most played": { played: "often", order: "plays", limit: 50 },
  "Never played": { played: "never", order: "random", limit: 50 }
};

const ENERGY = { "1,2": "Low", "3,3": "Medium", "4,5": "High" };
const TAGS = Object.keys(TAG_FIELDS).filter((name) => name !== "energy");

/** One list per tag, with the values that the library has. Rules of a playlist stay, also without songs. */
function drawTags(rules) {
  const used = library.tracks.filter((track) => track.kind === "music").map((track) => trusted.get(track.path)).filter(Boolean);
  const box = $("smart-tags");
  box.hidden = !used.length && !rules.energy && !TAGS.some((name) => rules[name]);
  box.open = Boolean(rules.energy) || TAGS.some((name) => rules[name]);
  const list = (name, label, options) => el("div", { class: "flex min-w-0 flex-col gap-1.5" }, el("label", { for: `smart-${name}`, class: "label" }, label),
    el("select", { id: `smart-${name}`, name, class: "input" }, el("option", { value: "" }, "Any"), options.map(([value, text, count]) => el("option", { value }, `${text} (${count})`))));
  $("smart-tags-body").replaceChildren(...Object.entries(TAG_FIELDS).map(([name, { label, values }]) => {
    if (name === "energy") return list(name, label, Object.entries(ENERGY).map(([value, text]) => [value, text, used.filter((tags) => tags.energy >= value[0] && tags.energy <= value[2]).length]));
    const count = (value) => used.filter((tags) => [tags[name]].flat().includes(value)).length;
    return list(name, label, values.map((value) => [value, tagText(value), count(value)]).filter(([value, , songs]) => songs || rules[name] === value));
  }));
  for (const name of [...TAGS, "energy"]) form.elements[name].value = String(rules[name] || "");
}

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
  drawTags(rules);
  drawCount();
}

function read() {
  const { liked, artist, added, played, order, limit } = form.elements;
  const [kind, days] = played.value.split(":");
  return {
    ...(liked.checked && { liked: true }), ...(artist.value.trim() && { artist: artist.value.trim() }), ...(added.value && { added: Number(added.value) }),
    ...(kind && { played: kind }), ...(days && { days: Number(days) }),
    ...(form.elements.energy.value && { energy: form.elements.energy.value.split(",").map(Number) }),
    ...Object.fromEntries(TAGS.map((name) => [name, form.elements[name].value]).filter(([, value]) => value)), order: order.value, limit: Number(limit.value)
  };
}

const drawCount = () => setText($("smart-count"), `${plural(songsForRules(read(), library.tracks, { stats, tags: trusted, isLiked }).length, "song")} right now. The list keeps itself up to date.`);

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
