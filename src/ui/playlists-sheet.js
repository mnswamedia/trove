import { $, el, icon, setText } from "../lib/dom.js";
import { createStep } from "../lib/back-stack.js";
import { formatTime, plural } from "../lib/format.js";
import { rowGestures } from "../lib/gestures.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { VirtualList } from "../lib/virtual-list.js";
import { hasWorker } from "../services/api.js";
import { libraryChanged, trackFor } from "../services/library.js";
import { isKept, setKept } from "../services/keep.js";
import { offlineChanged, isSaved } from "../services/offline.js";
import {
  addToPlaylist, createPlaylist, deletePlaylist, FAVORITES, findPlaylist, itemsOf, playlistsChanged, QUEUE, removeFromPlaylist, replacePlaylist, smartPlaylists, sync, syncState, userPlaylists
} from "../services/playlists.js";
import { playerChanged, playFrom, state, upcoming } from "../player/player.js";
import { confirmAction } from "./confirm.js";
import { openSmart } from "./smart-sheet.js";
import { createRow, ROW_HEIGHT, updateRow } from "./track-row.js";
import { tagsChanged } from "../services/tags.js";
import { openPicker, openTrackMenu, playNext } from "./track-menu.js";

let tab = "queue";
let openId = null; // the playlist whose songs are shown
let scrolled = 0; // where the list of playlists was
let openImport = () => {};
let openFinder = () => {};

const sheet = createSheet($("playlists-sheet"), {
  onOpen(options = {}) {
    inside.close();
    tab = options.tab || tab;
    openId = options.id || null; // from Home: Back then leads there, not to the other playlists
    draw();
    if (openId) list.scrollTo(0);
    sync();
  }
});
export const openPlaylists = sheet.open;

const body = $("playlists-body");
const toolbar = el("div", { class: "flex shrink-0 flex-wrap items-center gap-2 px-4 py-3 sm:px-6" });
const scroller = el("div", { class: "min-h-0 flex-1 overflow-y-auto overscroll-contain" });
const cards = el("div", { class: "min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-6 sm:px-6" });
body.append(toolbar, scroller, cards);

const inside = createStep(() => {
  openId = null;
  draw();
  cards.scrollTop = scrolled;
});

function showPlaylist(id) {
  scrolled = cards.scrollTop;
  openId = id;
  inside.open();
  draw();
  list.scrollTo(0);
}

function showAll() {
  openId = null;
  inside.close();
  draw();
}

const remove = (track) => removeFromPlaylist(openId || QUEUE, [track.path]);
const list = new VirtualList(scroller, {
  rowHeight: ROW_HEIGHT,
  create: () => createRow({ onOpen: play, trailing: [["x", "Remove", remove]] }),
  update(row, item) {
    updateRow(row, item);
    if (item.fromList || isSmart(openId)) row.parts.buttons[0].hidden = true; // belongs to the folder or playlist, not to the queue
  }
});

const isSmart = (id) => Boolean(id && findPlaylist(id)?.rules);
const songsOf = (id) => itemsOf(id).map(trackFor);

function play(track) {
  if (openId) return playFrom(songsOf(openId), track);
  if (!track.fromList) removeFromPlaylist(QUEUE, [track.path]);
  return playFrom([track, ...upcoming().map((path) => trackFor({ path })).filter((item) => item.path !== track.path)], track);
}

const button = (name, label, onclick, extra = "") => el("button", { type: "button", class: `btn ${extra}`, onclick }, icon(name), label);

function draw() {
  if (!sheet.isOpen) return;
  const queue = itemsOf(QUEUE);
  setText($("queue-count"), queue.length);
  setText($("playlists-count"), userPlaylists().length + smartPlaylists().length);
  for (const item of $("playlists-sheet").querySelectorAll("[data-tab]")) item.setAttribute("aria-selected", item.dataset.tab === tab);
  setText($("playlists-subtitle"), !hasWorker() ? "Saved on this device. Add the Worker to sync."
    : syncState.error ? `Not synced yet. ${syncState.error.message}`
      : syncState.pending ? "Syncing…" : "Synced between your devices");
  if (openId && !findPlaylist(openId) && openId !== FAVORITES) {
    openId = null;
    inside.close();
  }
  const showCards = tab === "playlists" && !openId;
  cards.hidden = !showCards;
  scroller.hidden = showCards;
  if (showCards) drawCards();
  else if (openId) drawPlaylist();
  else drawQueue(queue);
}

function drawQueue(queue) {
  const queued = queue.map(trackFor);
  const names = new Set(queued.map((track) => track.path));
  const after = upcoming().filter((path) => !names.has(path)).map((path) => ({ ...trackFor({ path }), fromList: true }));
  toolbar.replaceChildren(
    el("p", { class: "min-w-0 flex-1 text-xs text-muted" }, queued.length ? `${plural(queued.length, "song")} in your queue${after.length ? ", then the list you are playing" : ""}`
      : after.length ? "Next from the list you are playing" : "Nothing is up next. Swipe a song to the right to queue it."),
    queued.length ? button("bookmark-plus", "Save", () => openPicker(queued)) : "",
    queued.length ? button("trash-2", "Clear", () => {
      replacePlaylist(QUEUE, []);
      toast("Queue cleared.", { action: "Undo", onAction: () => addToPlaylist(QUEUE, queued) });
    }) : ""
  );
  list.setItems([...queued, ...after]);
}

function drawCards() {
  const input = el("input", { class: "input", maxlength: "200", placeholder: "New playlist name", "aria-label": "New playlist name", required: true });
  if (!toolbar.querySelector("form")) {
    toolbar.replaceChildren(el("form", {
      class: "flex w-full gap-2",
      onsubmit(event) {
        event.preventDefault();
        createPlaylist(input.value);
        input.value = "";
      }
    }, input, el("button", { class: "btn btn-primary shrink-0" }, icon("plus"), "Create")));
  }
  const card = ({ id, name, items }, symbol, style = "") => {
    const seconds = items.reduce((sum, item) => sum + (trackFor(item).duration || 0), 0);
    return el("div", { class: `card flex items-center gap-2 p-2 ${style}` },
      el("button", { type: "button", class: "flex min-w-0 flex-1 items-center gap-3 text-left", onclick: () => showPlaylist(id) },
        el("span", { class: "sheet-icon !bg-raised" }, symbol),
        el("span", { class: "min-w-0" },
          el("span", { class: "block truncate text-sm font-semibold text-heading" }, name),
          el("span", { class: "block text-xs text-faint" }, plural(items.length, "song") + (seconds ? ` · ${formatTime(seconds)}` : "")))),
      el("button", { type: "button", class: "btn-icon", "aria-label": `Play ${name}`, title: "Play", disabled: !items.length, onclick: () => playAll(id) }, icon("play", "w-5 h-5")));
  };
  cards.replaceChildren(
    hasWorker() ? button("list-plus", "Find a playlist on YouTube", () => openFinder(), "w-full") : "",
    card(findPlaylist(FAVORITES) || { id: FAVORITES, name: "Liked Songs", items: [] }, icon("heart", "w-4 h-4 text-like filled")),
    ...userPlaylists().map((playlist) => card(playlist, icon("list-music"))),
    el("div", { class: "flex items-center justify-between gap-2 pt-3" }, el("h3", { class: "section-title" }, "Smart playlists"),
      button("wand-sparkles", "New", () => openSmart(null, showPlaylist))),
    ...smartPlaylists().map(({ id, name }) => card({ id, name, items: itemsOf(id) }, icon("wand-sparkles"))),
    smartPlaylists().length ? "" : el("p", { class: "hint" }, "They fill themselves, for example with liked songs you have not played for a month.")
  );
}

function playAll(id) {
  const tracks = songsOf(id).filter((track) => !track.missing);
  if (!tracks.length) return toast("These songs are not in your library.");
  return playFrom(tracks, state.shuffle ? tracks[Math.floor(Math.random() * tracks.length)] : tracks[0]);
}

function drawPlaylist() {
  const { name } = findPlaylist(openId) || { name: "Liked Songs" };
  const tracks = songsOf(openId);
  const id = openId;
  const smart = isSmart(id);
  const kept = isKept(id);
  toolbar.replaceChildren(
    el("div", { class: "-ml-2 flex min-w-0 basis-full items-center gap-1 sm:flex-1 sm:basis-0" }, // its own line on phones, so the name stays readable
      el("button", { type: "button", class: "btn-icon", title: "All playlists", "aria-label": "All playlists", onclick: showAll }, icon("arrow-left", "w-5 h-5")),
      el("h3", { class: "min-w-0 truncate text-sm font-bold text-heading" }, name)),
    button("play", "Play", () => playAll(id), "btn-primary"),
    el("button", {
      type: "button", class: "btn-icon", title: "Keep on this device", "aria-label": "Keep this playlist on this device", "aria-pressed": String(kept), onclick: () => keep(id, tracks)
    }, icon(kept ? "circle-check" : "cloud-download", kept ? "w-5 h-5 text-good" : "w-4 h-4")),
    smart ? el("button", { type: "button", class: "btn-icon", title: "Edit rules", "aria-label": "Edit rules", onclick: () => openSmart(findPlaylist(id)) }, icon("pencil")) : "",
    id === FAVORITES || smart ? "" : el("button", { type: "button", class: "btn-icon", title: "Download songs into this playlist", "aria-label": "Download songs into this playlist", onclick: () => openImport({ playlistId: id }) }, icon("download")),
    id === FAVORITES ? "" : el("button", { type: "button", class: "btn-icon", title: "Delete playlist", "aria-label": "Delete playlist", onclick: () => removeList(id, name) }, icon("trash-2"))
  );
  list.setItems(tracks);
}

async function removeList(id, name) {
  if (!await confirmAction("Delete playlist", `"${name}" will be deleted on all your devices. The songs stay in your library.`, "Delete")) return;
  showAll();
  deletePlaylist(id);
}

function keep(id, tracks) {
  const on = !isKept(id);
  setKept(id, on);
  draw();
  if (!on) return toast("No longer kept. Its songs stay until newer ones need the space.");
  const missing = tracks.filter((track) => !track.missing && !isSaved(track.path)).length;
  return toast(missing ? `Downloading ${plural(missing, "song")}. Songs you add later follow by themselves.` : "Kept on this device, with songs you add later.");
}

export function startPlaylists(actions) {
  ({ openImport, openFinder } = actions);
  $("playlists-sheet").addEventListener("click", ({ target }) => {
    const chosen = target.closest("[data-tab]")?.dataset.tab;
    if (!chosen) return;
    tab = chosen;
    showAll();
  });
  rowGestures(scroller, { onRight: playNext, onLeft: (track) => openPicker([track]), onLongPress: (track) => openTrackMenu(track, { onPlay: play }) });
  for (const source of [playlistsChanged, libraryChanged, tagsChanged]) source.on(draw);
  offlineChanged.on(() => { if (sheet.isOpen) list.refresh(); });
  let last = null;
  playerChanged.on(() => {
    const now = `${state.track?.path} ${state.playing} ${state.shuffle}`;
    if (now !== last) draw();
    last = now;
  });
}
