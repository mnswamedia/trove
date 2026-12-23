import { $, el, icon, setText } from "../lib/dom.js";
import { plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { SONGS_AT_ONCE, TAG_FIELDS } from "../../workers/tags.js";
import { hasWorker } from "../services/api.js";
import { libraryChanged } from "../services/library.js";
import { correctTags, saveTagging, stopTagging, tagging, tagged, tagRow, tagsChanged, tagUntagged, unsure, untagged } from "../services/tags.js";

export const tagText = (value) => { const text = String(value); return text[0].toUpperCase() + text.slice(1); };
const fail = (err) => toast(err.message, { duration: 6000 });

/* ----------------------------------------------------------------- Editor */

let editing = { tracks: [], values: {}, touched: new Set() };
const editor = createSheet($("tags-sheet"));

/** For several songs, a field starts with what they have in common. Only fields that are touched are changed. */
export function openTags(tracks, { onDone } = {}) {
  const all = tracks.map((track) => tagRow(track.path)?.tags);
  const values = Object.fromEntries(Object.entries(TAG_FIELDS).map(([name, { max }]) => {
    const [first] = all;
    if (max) return [name, (first?.[name] || []).filter((value) => all.every((tags) => tags?.[name].includes(value)))];
    return [name, first && first.confidence !== "low" && all.every((tags) => tags?.[name] === first[name]) ? first[name] : null];
  }));
  editing = { tracks, values, touched: new Set(), onDone };
  setText($("tags-subtitle"), tracks.length === 1 ? tracks[0].title : `${plural(tracks.length, "song")}. Only what you change is saved.`);
  $("tags-error").hidden = true;
  $("tags-reset").hidden = !tracks.some((track) => tagRow(track.path)?.edited);
  $("tags-body").replaceChildren(...Object.entries(TAG_FIELDS).map(fieldOf));
  editor.open();
}

function fieldOf([name, { label, max, values }]) {
  const { values: chosen, touched } = editing;
  const has = (value) => (max ? chosen[name].includes(value) : chosen[name] === value);
  const chips = values.map((value) => el("button", {
    type: "button", class: "chip", "aria-pressed": String(has(value)), onclick() {
      if (max && !has(value) && chosen[name].length >= max) return void toast(`At most ${max} here.`);
      chosen[name] = max ? (has(value) ? chosen[name].filter((other) => other !== value) : [...chosen[name], value]) : value;
      touched.add(name);
      chips.forEach((chip, i) => chip.setAttribute("aria-pressed", has(values[i])));
    }
  }, tagText(value)));
  return el("div", { role: "group", "aria-label": label, class: "flex flex-col gap-1.5" },
    el("p", { class: "label" }, label, max && el("span", { class: "font-normal text-faint" }, ` up to ${max}`)), el("div", { class: "flex flex-wrap gap-1.5" }, chips));
}

async function finish(change, message) {
  const { tracks, onDone } = editing;
  const buttons = [$("tags-save"), $("tags-reset")];
  for (const button of buttons) button.disabled = true;
  try {
    await correctTags(tracks, change);
    editor.close();
    onDone?.();
    toast(message);
  } catch (err) {
    setText($("tags-error"), err.message);
    $("tags-error").hidden = false;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function saveTags() {
  const { values, touched, tracks } = editing;
  if (!touched.size && tracks.length > 1) return editor.close();
  const changed = Object.fromEntries([...touched].map((name) => [name, values[name]]));
  return finish((tags) => ({ ...tags, ...changed }), "Tags saved.");
}

/* ----------------------------------------------------------------- Review */

let reviewed = []; // the songs of the trial, or null for those that need a look
const review = createSheet($("tag-review-sheet"), { onOpen: drawReview });

const summary = (tags) => (tags.confidence === "low" ? "Not recognised"
  : [...tags.mood, `energy ${tags.energy}`, ...tags.good_for, tags.language, tags.decade, ...tags.style, tags.vocals, tags.version].filter((text) => !["unknown", "original"].includes(text)).join(" · "));

function drawReview() {
  if (!review.isOpen) return;
  const trial = Boolean(reviewed);
  const tracks = reviewed || unsure();
  setText($("tag-review-title"), trial ? "Check the first tags" : "Needs a look");
  setText($("tag-review-subtitle"), trial ? "Tap a song to correct it." : "Gemini did not recognise these songs. Tap one to tag it.");
  $("tag-review-body").replaceChildren(...(tracks.length ? tracks.map((track) => {
    const tags = tagRow(track.path)?.tags;
    return el("button", { type: "button", class: "flex w-full items-center gap-2 border-b border-line/60 py-2 text-left hover:bg-hover", onclick: () => openTags([track]) },
      el("span", { class: "min-w-0 flex-1" }, el("span", { class: "block truncate text-sm font-semibold text-heading" }, track.title),
        el("span", { class: `line-clamp-2 text-xs ${tags?.confidence === "low" ? "text-busy" : "text-faint"}` }, tags ? tagText(summary(tags)) : "No tags")), icon("pencil", "w-4 h-4 text-faint"));
  }) : [el("p", { class: "hint py-8 text-center" }, "Nothing left to check.")]));
  $("tag-review-foot").hidden = !trial;
  setText($("tag-review-go"), untagged().length ? `Tag the other ${plural(untagged().length, "song")}` : "Looks good");
}

function openReview(tracks) {
  reviewed = tracks;
  review.open();
}

/** Without corrections, the trial leaves nothing behind. */
async function throwAway() {
  const tracks = reviewed.filter((track) => !tagRow(track.path)?.edited);
  try {
    if (tracks.length) await correctTags(tracks, () => null);
    review.close();
    toast("The tags of the trial are gone.");
  } catch (err) {
    fail(err);
  }
}

async function approve() {
  try {
    await saveTagging({ approved: true });
    review.close();
    await tagRest();
  } catch (err) {
    fail(err);
  }
}

/* --------------------------------------------------------------- Settings */

async function tagRest() {
  if (!untagged().length) return;
  const done = await tagUntagged();
  const left = untagged().length;
  toast(left ? `${plural(done.length, "song")} tagged, ${left} left.` : `${plural(done.length, "song")} tagged.`);
}

async function press() {
  if (tagging.running) {
    stopTagging();
    setText($("tag-btn"), "Stopping…");
    $("tag-btn").disabled = true;
    return;
  }
  try {
    if (tagging.approved) return void await tagRest();
    // A trial that was left open is shown again instead of starting another one.
    const earlier = tagged();
    openReview(earlier.length ? earlier : await tagUntagged({ trial: true }));
  } catch (err) {
    fail(err);
  }
}

function drawSettings() {
  const { running, approved, automatic } = tagging;
  const waiting = untagged().length;
  const looks = unsure().length;
  const button = $("tag-btn");
  $("tags-section").hidden = !hasWorker();
  button.disabled = !running && !waiting && approved;
  setText(button, running ? "Stop" : approved ? `Tag untagged songs (${waiting})` : tagged().length ? "Check the first tags" : `Tag untagged songs (${waiting})`);
  setText($("tag-status"), running ? `Tagging ${Math.min(running.done + SONGS_AT_ONCE, running.total)} of ${running.total}…`
    : approved ? `${plural(tagged().length, "song")} tagged.` : `Starts with a trial of ${SONGS_AT_ONCE} songs for you to check.`);
  $("tag-looks").hidden = !looks || !approved;
  setText($("tag-looks"), `${looks} ${looks === 1 ? "needs" : "need"} a look`);
  $("tag-auto-box").hidden = !approved;
  $("set-tags").checked = automatic;
}

export function startTags() {
  $("tags-save").addEventListener("click", saveTags);
  $("tags-reset").addEventListener("click", () => finish(() => null, "Untagged. Gemini can tag it again."));
  $("tag-btn").addEventListener("click", press);
  $("tag-looks").addEventListener("click", () => openReview(null));
  $("tag-review-go").addEventListener("click", approve);
  $("tag-review-drop").addEventListener("click", throwAway);
  $("set-tags").addEventListener("change", ({ target }) => saveTagging({ automatic: target.checked }).catch((err) => { target.checked = !target.checked; fail(err); }));
  for (const source of [tagsChanged, libraryChanged]) source.on(() => { drawSettings(); drawReview(); });
  drawSettings();
}
