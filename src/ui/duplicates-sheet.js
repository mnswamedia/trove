import { $, el, icon, setText } from "../lib/dom.js";
import { formatBytes, formatTime, plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { showCover } from "../services/covers.js";
import { findDuplicates, groupKey, suggest } from "../services/duplicates.js";
import { library, libraryChanged, moveToTrash, restoreFromTrash } from "../services/library.js";
import { listsWith, swapSongs, undoSwap } from "../services/playlists.js";
import { stats } from "../services/stats.js";
import { playFrom } from "../player/player.js";

const IGNORED = "trove_not_duplicates";
const SHOWN = 40;
let ignored = new Set();
try { ignored = new Set(JSON.parse(localStorage.getItem(IGNORED))); } catch (_) {}

const choices = new Map(); // group -> path of the song to keep
let busy = false;

const sheet = createSheet($("duplicates-sheet"), { onOpen: draw });

const plays = (track) => stats.songs.get(track.path)?.plays || 0;
const lists = (track) => listsWith(track.path).length;

function draw() {
  const groups = findDuplicates(library.tracks).filter((group) => !ignored.has(groupKey(group)));
  setText($("duplicates-subtitle"), groups.length ? `${plural(groups.length, "song")} more than once` : "Nothing found");
  $("duplicates-body").replaceChildren(...(groups.length ? groups.slice(0, SHOWN).map(card)
    : [el("p", { class: "hint py-8 text-center" }, "No song seems to be in your library twice.")]),
  groups.length > SHOWN ? el("p", { class: "hint py-3 text-center" }, `${groups.length - SHOWN} more follow after these.`) : "");
}

function card(group) {
  const key = groupKey(group);
  if (!group.some((track) => track.path === choices.get(key))) choices.set(key, suggest(group, { plays, lists }).path);
  const row = (track) => {
    const img = el("img", { alt: "", hidden: true, decoding: "async" });
    const used = lists(track);
    queueMicrotask(() => showCover(img, track));
    return el("div", { class: "flex items-center gap-1" },
      el("label", { class: "flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-1.5" },
        el("input", { type: "radio", name: key, class: "h-5 w-5 shrink-0 accent-accent", checked: choices.get(key) === track.path, onchange: () => choices.set(key, track.path) }),
        el("span", { class: "row-cover" }, icon("music"), img),
        el("span", { class: "min-w-0 flex-1" },
          el("span", { class: "line-clamp-2 text-sm font-semibold text-heading" }, track.title),
          el("span", { class: "block truncate text-xs text-faint" }, [track.artist, track.album].filter(Boolean).join(" · ")),
          el("span", { class: "block text-xs text-faint" }, [formatTime(track.duration || NaN), formatBytes(track.size), plural(plays(track), "play"), used && `in ${plural(used, "playlist")}`].filter(Boolean).join(" · ")))),
      el("button", { type: "button", class: "btn-icon", title: "Listen", "aria-label": `Listen to ${track.title}`, onclick: () => playFrom([track], track) }, icon("play")));
  };
  return el("section", { class: "card mb-3 p-3", "aria-label": group[0].title },
    ...group.map(row),
    el("div", { class: "mt-2 flex flex-wrap justify-end gap-2" },
      el("button", { type: "button", class: "btn", onclick: () => ignore(key) }, "Not duplicates"),
      el("button", { type: "button", class: "btn btn-primary", onclick: () => clean(group, choices.get(key)) }, group.length > 2 ? "Keep this, trash the others" : "Keep this, trash the other")));
}

function saveIgnored() {
  localStorage.setItem(IGNORED, JSON.stringify([...ignored]));
  draw();
}

function ignore(key) {
  ignored.add(key);
  saveIgnored();
  toast("This pair will not be shown again on this device.", { action: "Undo", onAction: () => { ignored.delete(key); saveIgnored(); } });
}

/** The other copies go to the trash, and the kept one takes their places in playlists and likes. */
async function clean(group, path) {
  if (busy) return;
  busy = true;
  const keep = group.find((track) => track.path === path);
  const others = group.filter((track) => track !== keep);
  try {
    await moveToTrash(others);
    const swapped = swapSongs(others.map((track) => track.path), keep);
    toast(`Kept "${keep.title}".`, {
      action: "Undo",
      onAction: () => restoreFromTrash(others).then(() => undoSwap(swapped)).catch((err) => toast(err.message, { duration: 5000 }))
    });
  } catch (err) {
    toast(err.message, { duration: 5000 });
  } finally {
    busy = false;
  }
}

export function startDuplicates() {
  $("duplicates-btn").addEventListener("click", () => sheet.open());
  libraryChanged.on(() => { if (sheet.isOpen) draw(); });
}
