import { $, el, icon, setText } from "../lib/dom.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { addToPlaylist, createPlaylist, isLiked, itemsOf, playlistsChanged, QUEUE, queueNext, toggleLike, userPlaylists } from "../services/playlists.js";
import { isDownloaded, removeOffline, saveOffline } from "../services/offline.js";
import { inKeptPlaylist } from "../services/keep.js";
import { artistsOf } from "../services/mixes.js";
import { library } from "../services/library.js";
import { isPlayable } from "../services/tracks.js";
import { formatBytes, plural } from "../lib/format.js";
import { confirmAction } from "./confirm.js";
import { openTags } from "./tags-sheet.js";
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

export function queueAll(tracks) {
  const queued = new Set(itemsOf(QUEUE).map((item) => item.path));
  const added = tracks.filter((track) => !queued.has(track.path));
  if (added.length) addToPlaylist(QUEUE, added);
  toast(added.length ? `Added ${plural(added.length, "song")} to the queue.` : "Already in the queue.");
}

const BIG = 500 * 1024 ** 2;
/** Downloads songs one after the other, or removes them if all of them are here already. */
export async function keepAllOffline(tracks, { onStart }) {
  const missing = tracks.filter((track) => !isDownloaded(track.path));
  if (!missing.length) {
    const free = tracks.filter((track) => !inKeptPlaylist(track.path));
    onStart();
    await removeOffline(free.map((track) => track.path));
    return toast(free.length === tracks.length ? `Removed ${plural(free.length, "song")} from this device.`
      : `Removed ${plural(free.length, "song")}. The others are in a playlist that you keep on this device.`);
  }
  const size = missing.reduce((sum, track) => sum + track.size, 0);
  if (size > BIG && !await confirmAction("Keep on this device?", `${plural(missing.length, "song")} will be downloaded, ${formatBytes(size)} in all.`, "Download")) return undefined;
  onStart();
  toast(`Downloading ${plural(missing.length, "song")}…`);
  let failed = 0;
  let inARow = 0;
  for (const [index, track] of missing.entries()) {
    try {
      await saveOffline(track, { pinned: true });
      inARow = 0;
    } catch (err) {
      if (err.name === "QuotaExceededError") return toast(`There is not enough space on this device. ${plural(index - failed, "song")} saved.`, { duration: 6000 });
      failed += 1;
      inARow += 1;
      if (inARow === 3) return toast(`The downloads stopped, because they keep failing. ${plural(index + 1 - failed, "song")} saved.`, { duration: 6000 });
    }
  }
  return toast(failed ? `${plural(missing.length - failed, "song")} saved, ${failed} failed.` : `${plural(missing.length, "song")} ready offline.`);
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
    known && track.kind === "music" && ["tags", "Edit tags", () => openTags([track])],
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
let onPicked;
const picker = createSheet($("picker-sheet"), { onOpen: drawPicker });

export function openPicker(tracks, { onDone } = {}) {
  picked = tracks;
  onPicked = onDone;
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
  onPicked?.();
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
