import { $, el, icon, setText } from "../lib/dom.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { addToPlaylist, createPlaylist, isLiked, itemsOf, playlistsChanged, QUEUE, queueNext, toggleLike, userPlaylists } from "../services/playlists.js";
import { isDownloaded, removeOffline, saveOffline } from "../services/offline.js";
import { inKeptPlaylist } from "../services/keep.js";
import { artistsOf } from "../services/mixes.js";
import { library } from "../services/library.js";
import { isPlayable } from "../services/tracks.js";
import { plural } from "../lib/format.js";
import { openEditor, trash } from "./track-editor.js";

const menu = createSheet($("track-sheet"));

export function playNext(track) {
  queueNext([track]);
  toast(`"${track.title}" plays next.`);
}

export function addToQueue(track) {
  if (itemsOf(QUEUE).some((item) => item.path === track.path)) return toast("Already in the queue.");
  addToPlaylist(QUEUE, [track]);
  return toast(`Added "${track.title}" to the queue.`);
}

export async function keepOffline(track) {
  if (isDownloaded(track.path)) {
    if (inKeptPlaylist(track.path)) return toast("This song is in a playlist that you keep on this device.");
    await removeOffline([track.path]);
    return toast("Removed from this device.");
  }
  toast(`Downloading "${track.title}"…`);
  try {
    await saveOffline(track, { pinned: true });
    return toast(`"${track.title}" is ready offline.`);
  } catch (err) {
    return toast(err.name === "QuotaExceededError" ? "There is not enough space on this device." : `Download failed. ${err.message}`);
  }
}

let openArtist = () => {};
let openAlbum = () => {};
export const startTrackMenu = (actions) => { ({ openArtist, openAlbum } = actions); };

export function openTrackMenu(track, { onPlay, extra = [] } = {}) {
  setText($("track-title"), track.title);
  setText($("track-subtitle"), track.artist || track.name);
  const known = library.byPath.has(track.path);
  const playable = isPlayable(track);
  const actions = [
    onPlay && ["play", "Play now", () => onPlay(track)],
    playable && ["list-start", "Play next", () => playNext(track)],
    playable && ["list-end", "Add to queue", () => addToQueue(track)],
    playable && ["bookmark-plus", "Save to playlist", () => openPicker([track])],
    playable && ["heart", isLiked(track.path) ? "Unlike" : "Like", () => toggleLike(track)],
    isDownloaded(track.path) ? ["cloud-off", "Remove from this device", () => keepOffline(track)] : ["cloud-download", "Keep on this device", () => keepOffline(track)],
    ...artistsOf(track).slice(0, 2).map((name) => known && ["user", `Go to ${name}`, () => openArtist(name)]),
    known && track.album && ["disc-3", "Go to album", () => openAlbum(track.album)],
    track.youtubeId && ["external-link", "Open on YouTube", () => window.open(`https://www.youtube.com/watch?v=${track.youtubeId}`, "_blank", "noopener")],
    track.youtubeId && ["link", "Copy YouTube link", () => copy(`https://youtu.be/${track.youtubeId}`)],
    known && playable && ["pencil", "Edit details", () => openEditor(track)],
    known && ["trash-2", "Move to trash", () => trash(track)],
    ...extra
  ].filter(Boolean);
  $("track-actions").replaceChildren(...actions.map(([name, label, run]) =>
    el("button", { type: "button", role: "menuitem", class: "menu-item !px-6 !py-3", onclick: () => { menu.close(); run(); } }, icon(name, "w-4 h-4 text-muted"), label)));
  menu.open();
}

export async function copy(text, message = "Copied.") {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch (_) {
    toast("The browser did not allow copying.");
  }
}

let picked = [];
const picker = createSheet($("picker-sheet"), { onOpen: drawPicker });

export function openPicker(tracks) {
  picked = tracks;
  setText($("picker-subtitle"), tracks.length === 1 ? tracks[0].title : plural(tracks.length, "song"));
  picker.open();
}

function drawPicker() {
  const lists = userPlaylists();
  $("picker-body").replaceChildren(...(lists.length ? lists.map((list) => {
    const has = picked.every((track) => list.items.some((item) => item.path === track.path));
    return el("button", {
      type: "button", class: "card flex items-center gap-3 p-3 text-left hover:bg-hover", disabled: has,
      onclick: () => { addToPlaylist(list.id, picked); done(list.name); }
    }, icon("list-music", "w-4 h-4 text-muted"),
    el("span", { class: "min-w-0 flex-1 truncate text-sm font-semibold text-heading" }, list.name),
    has ? icon("check", "w-4 h-4 text-good") : el("span", { class: "pill" }, list.items.length));
  }) : [el("p", { class: "hint py-4 text-center" }, "No playlists yet. Name your first one below.")]));
}
playlistsChanged.on(() => { if (picker.isOpen) drawPicker(); });

function done(name) {
  picker.close();
  toast(`Saved to "${name}".`);
}

$("picker-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("picker-name").value.trim();
  if (!name) return;
  $("picker-name").value = "";
  createPlaylist(name, picked);
  done(name);
});
