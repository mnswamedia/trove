import { $, el, icon, setText } from "../lib/dom.js";
import { dropLayer, pushLayer } from "../lib/back-stack.js";
import { plural } from "../lib/format.js";
import { toast } from "../lib/toast.js";
import { library, libraryChanged } from "../services/library.js";
import { isDownloaded, offlineChanged } from "../services/offline.js";
import { isPlayable } from "../services/tracks.js";
import { openTags } from "./tags-sheet.js";
import { openGroupEditor, trash } from "./track-editor.js";
import { keepAllOffline, openPicker, queueAll } from "./track-menu.js";

/**
 * Selecting several songs in the library. It survives searching and filtering, so songs from several
 * searches can be collected. Back, Escape, the cross and changing the tab end it.
 */
let picked = null; // a set of paths while selecting
let anchor = ""; // where a range with Shift starts
let layer = null;
let source = { files: () => [], everything: () => [], redraw() {}, reveal() {} };

export const isSelecting = () => picked !== null;
const tracks = () => [...picked].map((path) => library.byPath.get(path)).filter(Boolean);
/** A folder stands for all songs in it. */
const pathsOf = (item) => (item.isFolder ? library.tracks.filter((track) => track.path.startsWith(`${item.path}/`)).map((track) => track.path) : [item.path]);

function close() {
  picked = null;
  layer = null;
  anchor = "";
  draw();
}

export function endSelection() {
  if (!picked) return;
  const mine = layer;
  close();
  dropLayer(mine);
}

function set(paths, on) {
  if (!picked) {
    picked = new Set();
    layer = pushLayer(close);
  }
  for (const path of paths) picked[on ? "add" : "delete"](path);
  if (picked.size) draw();
  else endSelection();
}

/** Selects a song, or takes it out again. With `range`, everything between the last one and this one. */
export function pick(item, range = false) {
  const files = source.files().map((file) => file.path);
  const [from, to] = [files.indexOf(anchor), files.indexOf(item.path)];
  if (range && picked && from >= 0 && to >= 0) return void set(files.slice(Math.min(from, to), Math.max(from, to) + 1), true);
  anchor = item.path;
  const paths = pathsOf(item);
  const first = !picked;
  set(paths, !picked || !paths.every((path) => picked.has(path)));
  if (first && picked) source.reveal(item); // the bar can cover the row that was pressed
  return undefined;
}

/** The tick on a row. */
export const createTick = () => el("span", { class: "tick" }, icon("check", "w-4 h-4"));
export function markRow(row, item) {
  const button = row.querySelector("button");
  const paths = picked && !item.run ? pathsOf(item) : [];
  const on = paths.length > 0 && paths.every((path) => picked.has(path));
  row.classList.toggle("is-picked", on);
  row.classList.toggle("no-tick", Boolean(item.run));
  if (picked && !item.run) button.setAttribute("aria-pressed", on);
  else button.removeAttribute("aria-pressed");
}

function draw() {
  $("select-bar").hidden = !picked;
  $("library-list").classList.toggle("is-selecting", Boolean(picked));
  if (picked) {
    const chosen = tracks();
    const playable = chosen.filter(isPlayable);
    setText($("select-count"), `${chosen.length} selected`);
    const everything = source.everything();
    setText($("select-all"), everything.length && everything.every((path) => picked.has(path)) ? "Select none" : "Select all");
    for (const button of $("select-actions").children) button.disabled = !({ "select-trash": chosen, "select-tags": chosen.filter((track) => track.kind === "music") }[button.id] || playable).length;
    setText($("select-keep").lastElementChild, playable.length && playable.every((track) => isDownloaded(track.path)) ? "Remove" : "Keep");
  }
  source.redraw();
}

export function startSelection(from) {
  source = from;
  const on = (id, run) => $(id).addEventListener("click", run);
  const playable = () => tracks().filter(isPlayable);
  on("select-close", endSelection);
  on("select-all", () => {
    const paths = source.everything();
    set(paths, !paths.every((path) => picked.has(path)));
  });
  on("select-playlist", () => openPicker(playable(), { onDone: endSelection }));
  on("select-queue", () => { queueAll(playable()); endSelection(); });
  on("select-keep", () => keepAllOffline(playable(), { onStart: endSelection }));
  on("select-edit", () => openGroupEditor(playable(), { onDone: endSelection }));
  on("select-tags", () => openTags(tracks().filter((track) => track.kind === "music"), { onDone: endSelection }));
  on("select-trash", async () => { if (await trash(...tracks())) endSelection(); });
  addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !picked || document.querySelector("dialog[open], [popover]:popover-open:not(#toast)")) return;
    event.preventDefault();
    endSelection();
  });
  libraryChanged.on(() => {
    if (!picked) return;
    const left = [...picked].filter((path) => library.byPath.has(path));
    if (left.length === picked.size) return;
    if (!left.length) return void endSelection();
    toast(`${plural(picked.size - left.length, "selected song")} ${picked.size - left.length === 1 ? "is" : "are"} no longer in the library.`);
    picked = new Set(left);
    draw();
  });
  offlineChanged.on(() => { if (picked) draw(); });
}
