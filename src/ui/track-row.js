import { el, icon, setIcon, setPressed, setText } from "../lib/dom.js";
import { formatBytes, formatTime, plural } from "../lib/format.js";
import { showCover } from "../services/covers.js";
import { downloadProgress, isDownloaded } from "../services/offline.js";
import { isLiked, toggleLike } from "../services/playlists.js";
import { state } from "../player/player.js";

export const ROW_HEIGHT = 56; // .row is h-14
const KIND_ICONS = { music: "music", video: "video", image: "image", document: "file-text", other: "file" };

/**
 * One song or folder. Rows are reused while scrolling, so the buttons read `row.item`, which always
 * holds the song that is shown now. `trailing` adds buttons: [icon, label, handler(track)].
 */
export function createRow({ onOpen, trailing = [], like = true }) {
  const row = el("div", { class: "row" });
  const parts = {
    symbol: icon("music", "w-4 h-4"),
    cover: el("img", { alt: "", hidden: true, decoding: "async" }),
    title: el("span", { class: "block truncate text-sm font-semibold text-heading" }),
    meta: el("span", { class: "block truncate text-xs text-faint" }),
    badge: el("span", { class: "pill hidden sm:inline-flex" }),
    size: el("span", { class: "hidden w-16 shrink-0 text-right font-mono text-xs text-faint sm:block" }),
    saved: icon("circle-check", "w-3.5 h-3.5 text-good"),
    heart: like && el("button", { type: "button", class: "btn-icon like", onclick: () => toggleLike(row.item) }, icon("heart"))
  };
  parts.buttons = trailing.map(([name, label, action]) =>
    el("button", { type: "button", class: "btn-icon", title: label, onclick: () => action(row.item) }, icon(name)));
  row.parts = parts;
  row.append(el("div", { class: "row-body" },
    el("button", { type: "button", class: "flex h-full min-w-0 flex-1 items-center gap-3 text-left", onclick: (event) => onOpen(row.item, event) },
      el("span", { class: "row-cover" }, parts.symbol, parts.cover),
      el("span", { class: "min-w-0 flex-1" }, parts.title, parts.meta)),
    parts.saved, parts.badge, parts.size, parts.heart, parts.buttons));
  return row;
}

export function updateRow(row, item) {
  const { parts } = row;
  const isFolder = Boolean(item.isFolder);
  const current = !isFolder && state.track?.path === item.path;
  row.classList.toggle("is-current", current);
  setIcon(parts.symbol, isFolder ? item.symbol || "folder" : current && state.playing ? "audio-lines" : KIND_ICONS[item.kind] || "file");
  showCover(parts.cover, item);
  setText(parts.title, item.title);
  const progress = isFolder ? null : downloadProgress(item.path);
  const details = isFolder ? item.meta ? [item.meta] : [plural(item.count, "file"), formatBytes(item.size)]
    : [item.artist, item.duration ? formatTime(item.duration) : "", !item.artist && !item.duration && formatBytes(item.size)];
  setText(parts.meta, item.missing ? "No longer in the library"
    : progress !== null ? `Downloading ${Math.round(progress * 100)}%` : details.filter(Boolean).join(" · "));
  parts.badge.hidden = isFolder || !item.ext;
  setText(parts.badge, (item.ext || "").toUpperCase());
  setText(parts.size, item.size ? formatBytes(item.size) : "");
  parts.saved.classList.toggle("hidden", isFolder || !isDownloaded(item.path));
  const playable = !isFolder && (item.kind === "music" || item.kind === "video");
  if (parts.heart) {
    parts.heart.hidden = !playable;
    const liked = playable && isLiked(item.path);
    setPressed(parts.heart, liked, `${liked ? "Unlike" : "Like"} ${item.title}`);
  }
  for (const button of parts.buttons) {
    button.hidden = !playable;
    button.setAttribute("aria-label", `${button.title}: ${item.title}`);
  }
}
