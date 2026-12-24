import { $, el, icon, setText } from "../lib/dom.js";
import { createStep } from "../lib/back-stack.js";
import { plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { api } from "../services/api.js";
import { startIngest } from "../services/ingest.js";
import { findVideoId, library } from "../services/library.js";
import { playFrom, state } from "../player/player.js";
import { playNext } from "./track-menu.js";
import { restore } from "./track-editor.js";

let seed = null; // the song the suggestions belong to
let search = ""; // or what to look for on YouTube
let shownFor = null; // the song or search that `page` belongs to
let tab = "videos";
let page = { videoId: "", videos: [], playlists: [], more: null };
let detail = null; // an opened YouTube playlist
let scrolled = 0; // where the list was when it was opened
let status = null; // {loading} or {error}
let request = null;
const selected = new Set();
const requested = new Set();

const sheet = createSheet($("related-sheet"), {
  onOpen(query = "") {
    search = query;
    seed = search ? null : state.track;
    tab = "videos";
    const now = search ? `search ${search}` : seed?.path;
    if (now === shownFor && page.videos.length) return draw();
    shownFor = now;
    return load();
  },
  onClose: () => request?.abort()
});
export const openRelated = () => sheet.open();
export const openSearch = (query) => sheet.open(query);
const route = () => (search ? "/recommendations/search" : "/recommendations");

/** `params` can be a function, for values that have to be looked up first. */
async function ask(params, use, path = route()) {
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  status = { loading: true };
  draw();
  try {
    const query = typeof params === "function" ? await params(signal) : params;
    if (signal.aborted) return;
    const answer = await api(path, { params: query, signal, timeout: 30000 });
    if (signal.aborted) return;
    status = null;
    use(answer);
  } catch (err) {
    if (signal.aborted) return;
    status = { error: err };
  }
  draw();
}

function load(fresh = false) {
  selected.clear();
  inside.close();
  page = { videoId: "", videos: [], playlists: [], more: null };
  if (search) return ask({ q: search }, addPage);
  if (!seed) return draw();
  const { title, artist } = seed; // the Worker searches by these if there is no video, or it is gone
  return ask(async (signal) => ({ videoId: await findVideoId(seed, signal), title, artist, excludeShorts: true, ...(fresh && { fresh: 1 }) }), addPage);
}

function addPage(answer) {
  const known = new Set(page.videos.map((video) => video.id));
  const lists = new Set(page.playlists.map((playlist) => playlist.id));
  page = {
    videoId: answer.videoId || page.videoId,
    videos: [...page.videos, ...(answer.videos || []).filter((video) => !known.has(video.id))],
    playlists: [...page.playlists, ...(answer.playlists || []).filter((playlist) => !lists.has(playlist.id))],
    more: answer.continuation_token || null
  };
}

const inside = createStep(() => {
  request?.abort();
  detail = null;
  status = null;
  selected.clear();
  draw();
  $("related-body").scrollTop = scrolled;
});

const openDetail = (playlist) => {
  selected.clear();
  if (!detail) scrolled = $("related-body").scrollTop;
  $("related-body").scrollTop = 0;
  inside.open();
  detail = { ...playlist, tracks: [] };
  ask({ playlistId: playlist.id }, (answer) => { detail = { ...playlist, tracks: answer.tracks || [] }; }, "/recommendations");
};

const videosShown = () => (detail ? detail.tracks : tab === "videos" ? page.videos : []);
const selectable = () => videosShown().filter((video) => !library.byVideoId.has(video.id) && !inTrash(video));
const inTrash = (video) => library.trash.find((track) => track.youtubeId === video.id);

function draw() {
  if (!sheet.isOpen) return;
  setText($("related-title"), detail ? detail.title : search ? "YouTube" : "Related");
  setText($("related-subtitle"), detail ? detail.channel : search ? `Results for "${search}"` : seed?.title);
  $("related-back").hidden = !detail;
  $("related-tabs").hidden = Boolean(detail || search);
  for (const item of $("related-tabs").children) item.setAttribute("aria-selected", item.dataset.tab === tab);
  const rows = detail || tab === "videos" ? videosShown().map(videoRow) : page.playlists.map(playlistRow);
  const foot = status?.loading ? note("loader-circle", rows.length ? "" : "Looking on YouTube…")
    : status?.error ? note("circle-alert", status.error.message, "Try again", () => (detail ? openDetail(detail) : load()))
      : !rows.length ? note("search-x", "Nothing found.")
        : !detail && page.more ? el("button", { type: "button", class: "btn mx-auto my-3 flex", onclick: () => ask({ continuation: page.more, ...(!search && { videoId: page.videoId, excludeShorts: true }) }, addPage) }, "Show more") : "";
  const top = $("related-body").scrollTop;
  $("related-body").replaceChildren(...rows, foot);
  $("related-body").scrollTop = top;
  drawFooter();
}

function drawFooter() {
  const choices = selectable();
  $("related-footer").hidden = !choices.length;
  setText($("related-all"), choices.length && choices.every((video) => selected.has(video.id)) ? "Select none" : "Select all");
  setText($("related-download").lastElementChild, selected.size ? `Download ${selected.size}` : "Download");
  $("related-download").disabled = !selected.size;
}

function note(name, text, action, run) {
  return el("div", { class: "flex flex-col items-center gap-3 py-8 text-center text-sm text-muted" },
    icon(name, `w-6 h-6 ${name === "loader-circle" ? "animate-spin" : ""}`), text && el("p", { class: "max-w-xs" }, text),
    action && el("button", { type: "button", class: "btn", onclick: run }, action));
}

/** Only addresses from YouTube's own image servers are shown. */
const thumb = (src) => el("span", { class: "row-cover !h-11 !w-16" }, icon("music"),
  /^https:\/\/[\w.-]+\.(?:ytimg|ggpht|googleusercontent)\.com\//.test(src || "") && el("img", { src, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }));

function videoRow(video) {
  const owned = library.byVideoId.get(video.id);
  const trashed = !owned && inTrash(video);
  const check = el("input", {
    type: "checkbox", class: "h-5 w-5 shrink-0 accent-accent", "aria-label": `Select ${video.title}`, checked: selected.has(video.id), disabled: Boolean(owned || trashed),
    onchange: (event) => { if (event.target.checked) selected.add(video.id); else selected.delete(video.id); drawFooter(); }
  });
  const text = el("span", { class: "min-w-0 flex-1" },
    el("span", { class: "block truncate text-sm font-semibold text-heading" }, video.title),
    el("span", { class: "block truncate text-xs text-faint" }, [video.channel, video.duration, owned && "In your library", trashed && "In the trash"].filter(Boolean).join(" · ")));
  const waiting = requested.has(video.id);
  return el("div", { class: "flex items-center gap-2 border-b border-line/60 py-1.5" },
    el("label", { class: "flex min-w-0 flex-1 cursor-pointer items-center gap-3" }, check, thumb(video.thumbnail), text),
    owned ? el("button", { type: "button", class: "btn-icon", title: "Play", "aria-label": `Play ${owned.title}`, onclick: () => playFrom([owned], owned) }, icon("play"))
      : trashed ? el("button", { type: "button", class: "btn-icon", title: "Restore", "aria-label": `Restore ${trashed.title}`, onclick: () => restore([trashed]).then(draw) }, icon("undo-2")) : el("button", {
        type: "button", class: "btn-icon", title: "Download and play next", "aria-label": `Download ${video.title} and play it next`, disabled: waiting,
        onclick: () => download([video], true)
      }, icon(waiting ? "clock" : "list-start")),
    owned ? el("button", { type: "button", class: "btn-icon", title: "Play next", "aria-label": `Play ${owned.title} next`, onclick: () => playNext(owned) }, icon("list-start"))
      : el("a", { class: "btn-icon", href: `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`, target: "_blank", rel: "noopener", title: "Open on YouTube", "aria-label": `Open ${video.title} on YouTube` }, icon("external-link")));
}

const playlistRow = (playlist) => el("button", { type: "button", class: "flex w-full items-center gap-3 border-b border-line/60 py-1.5 text-left", onclick: () => openDetail(playlist) },
  thumb(playlist.thumbnail),
  el("span", { class: "min-w-0 flex-1" },
    el("span", { class: "block truncate text-sm font-semibold text-heading" }, playlist.title),
    el("span", { class: "block truncate text-xs text-faint" }, [playlist.channel, playlist.video_count].filter(Boolean).join(" · "))),
  icon("chevron-right"));

async function download(videos, next = false) {
  for (const video of videos) requested.add(video.id);
  draw();
  try {
    await startIngest(videos.map((video) => `https://www.youtube.com/watch?v=${video.id}`), { playNext: next });
    selected.clear();
    toast(next ? `Downloading "${videos[0].title}". It plays next when it is ready.` : `Downloading ${plural(videos.length, "song")}.`);
  } catch (err) {
    for (const video of videos) requested.delete(video.id);
    toast(err.message, { duration: 5000 });
  }
  draw();
}

export function startRelated() {
  $("related-refresh").addEventListener("click", () => (detail ? openDetail(detail) : load(true)));
  $("related-back").addEventListener("click", inside.close);
  $("related-tabs").addEventListener("click", ({ target }) => {
    const chosen = target.closest("[data-tab]")?.dataset.tab;
    if (!chosen) return;
    tab = chosen;
    draw();
  });
  $("related-all").addEventListener("click", () => {
    const ids = selectable().map((video) => video.id);
    const all = ids.every((id) => selected.has(id));
    for (const id of ids) if (all) selected.delete(id); else selected.add(id);
    draw();
  });
  $("related-download").addEventListener("click", () => download(videosShown().filter((video) => selected.has(video.id))));
}
