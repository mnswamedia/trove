import { $, attachMenu, el, icon, setIcon, setPressed, setText } from "../lib/dom.js";
import { dropLayer, pushLayer } from "../lib/back-stack.js";
import { debounce } from "../lib/emitter.js";
import { formatBytes, plural } from "../lib/format.js";
import { pullToRefresh, rowGestures } from "../lib/gestures.js";
import { toast } from "../lib/toast.js";
import { closeAllSheets } from "../lib/sheet.js";
import { VirtualList } from "../lib/virtual-list.js";
import { library, libraryChanged, refreshLibrary } from "../services/library.js";
import { downloadFile } from "../services/files.js";
import { isDownloaded, offlineChanged } from "../services/offline.js";
import { groupSongs, moodMixes } from "../services/mixes.js";
import { playlistsChanged } from "../services/playlists.js";
import { trusted, tagsChanged } from "../services/tags.js";
import { hasWorker } from "../services/api.js";
import { saveSettings, settings } from "../services/settings.js";
import { isPlayable, openFolder, searchTracks, sortTracks } from "../services/tracks.js";
import { playerChanged, playFrom, shufflePlay, state } from "../player/player.js";
import { drawHome } from "./home.js";
import { createTick, endSelection, isSelecting, markRow, pick, startSelection } from "./selection.js";
import { createRow, ROW_HEIGHT, updateRow } from "./track-row.js";
import { addToQueue, openPicker, openTrackMenu } from "./track-menu.js";

const FILTERS = { all: "All", music: "Music", video: "Video", document: "Documents", image: "Images", other: "Other" };
const SORTS = {
  "date-desc": "Newest", "date-asc": "Oldest", "name-asc": "Name A-Z", "name-desc": "Name Z-A", "size-desc": "Largest", "size-asc": "Smallest"
};

const TABS = ["home", "songs", "artists", "albums"];
const saved = settings.view;
const START = TABS.includes(settings.startTab) ? settings.startTab : "home";
const view = {
  tab: START,
  group: null, // an opened artist, album or mix: {type, key, name, back}. `back` is what was on screen before
  flat: saved.viewMode === "flat",
  filter: FILTERS[saved.filterType] ? saved.filterType : "all",
  sort: SORTS[`${saved.sortBy}-${saved.sortOrder}`] ? `${saved.sortBy}-${saved.sortOrder}` : "name-asc",
  folder: saved.currentDirectory || "",
  savedOnly: false,
  query: ""
};
let shown = []; // the files on screen, in order. Playback continues through this list.

const scroller = $("library-list");
const list = new VirtualList(scroller, {
  rowHeight: ROW_HEIGHT,
  create() {
    const row = createRow({ onOpen: open, trailing: [["ellipsis-vertical", "More", openMenu]] });
    row.querySelector(".row-cover").append(createTick());
    return row;
  },
  update(row, item) {
    updateRow(row, item);
    markRow(row, item);
  }
});

const openMenu = (track) => openTrackMenu(track, { onPlay: open, extra: [["list-checks", "Select songs", () => pick(track)]] });

function open(item, event) {
  if (item.run) return item.run();
  if (isSelecting() || event?.ctrlKey || event?.metaKey) return pick(item, event?.shiftKey);
  if (item.isFolder) return enterFolder(item.path);
  if (isPlayable(item)) return playFrom(shown.filter(isPlayable), item);
  return openFile(item);
}

async function openFile(item) {
  const tab = window.open("", "_blank"); // opened now, because browsers block it after a download
  toast(`Opening "${item.name}"…`);
  try {
    const blob = await downloadFile(item.path);
    // Shown as text or image only, so a page stored in the library cannot run scripts here.
    const type = item.kind === "image" && item.ext !== "svg" ? blob.type : item.ext === "pdf" ? "application/pdf" : "text/plain;charset=utf-8";
    const url = URL.createObjectURL(new Blob([blob], { type }));
    if (tab) tab.location = url;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    tab?.close();
    toast(err.message);
  }
}

/* ------------------------------------------------------- Moving around */

/**
 * Back goes the way a person would: clear the search, leave the artist, go up one folder, go to the
 * first tab. The steps follow from what is on screen, so it does not matter how one got there.
 */
const layers = [];
function countSteps() {
  const inFolders = view.tab === "songs" && !view.flat && !view.savedOnly && view.folder;
  let steps = Number(view.tab !== START) + (inFolders ? view.folder.split("/").length : 0) + Number(Boolean(view.query));
  for (let { group } = view; group; ({ group } = group.back)) steps += 1 + Number(Boolean(group.back.query));
  return steps;
}

function syncLayers() {
  const steps = countSteps();
  while (layers.length > steps) dropLayer(layers.pop());
  while (layers.length < steps) layers.push(pushLayer(() => { layers.pop(); stepBack(); }));
}

function stepBack() {
  if (view.query) clearSearch();
  else if (view.group) leaveGroup();
  else if (view.tab === "songs" && !view.flat && !view.savedOnly && view.folder) {
    showFolder(view.folder.split("/").slice(0, -1).join("/"));
    scroller.scrollTop = scrolls.get(view.folder) || 0;
  } else showTab(START);
}

const scrolls = new Map(); // folder -> where its list was when a folder in it was opened
function enterFolder(folder) {
  scrolls.set(view.folder, scroller.scrollTop);
  showFolder(folder);
}

function showFolder(folder) {
  view.folder = folder;
  draw({ top: true });
  saveView();
}

/** Breadcrumbs jump up. */
function jumpTo(folder) {
  endSelection();
  showFolder(folder);
}

function setQuery(query) {
  view.query = query;
  $("search").value = query;
}

function showTab(tab) {
  endSelection();
  Object.assign(view, { tab, group: null });
  setQuery("");
  draw({ top: true });
}

function enterGroup({ type, key, name }) {
  if (view.group?.type === type && view.group.key === key) return;
  view.group = { type, key, name, back: { group: view.group, query: view.query, scrollTop: scroller.scrollTop } };
  setQuery("");
  draw({ top: true });
}

function leaveGroup() {
  endSelection();
  const { group, query, scrollTop } = view.group.back;
  view.group = group;
  setQuery(query);
  draw({ top: true });
  scroller.scrollTop = scrollTop;
}

/** Shows an artist, album or mix from anywhere in the app. Back leads to where it was opened. */
export function openGroup(type, name) {
  closeAllSheets();
  endSelection();
  enterGroup({ type, key: name.toLowerCase(), name });
}
export const showSongs = () => showTab("songs");

const saveView = () => {
  const [sortBy, sortOrder] = view.sort.split("-");
  saveSettings({ view: { viewMode: view.flat ? "flat" : "tree", filterType: view.filter, sortBy, sortOrder, currentDirectory: view.folder } });
};

/** The tab that is marked. Searching from Home shows songs, and an artist belongs to Artists wherever it was opened. */
const currentTab = () => (view.group ? { artist: "artists", album: "albums", mix: "home" }[view.group.type] : view.tab === "home" && view.query ? "songs" : view.tab);

const searchRow = () => ({
  isFolder: true, symbol: "search", title: `Search YouTube for "${view.query}"`, meta: "Find and download new songs", path: "?", run: () => openSearch(view.query)
});

function drawGroups(type, top) {
  const query = view.query.toLowerCase();
  const groups = groupSongs(library.tracks, type).filter((group) => group.key.includes(query));
  list.setItems(groups.map((group) => ({
    isFolder: true, symbol: type === "artist" ? "user" : "disc-3", title: group.name, meta: plural(group.tracks.length, "song"), cover: group.cover, path: `?${group.key}`,
    run: () => enterGroup(group)
  })), { top });
  drawEmpty(!groups.length);
}

function drawGroup(top) {
  const { type, key, name } = view.group;
  if (type === "mix") shown = moodMixes(library.tracks, { tags: trusted, least: 1, most: Infinity }).find((mix) => mix.name === name)?.tracks || [];
  else shown = sortTracks(groupSongs(library.tracks, type).find((item) => item.key === key)?.tracks || [], "name");
  if (view.query) shown = searchTracks(shown, view.query);
  setText($("group-name"), view.group.name);
  setText($("group-count"), plural(shown.length, "song"));
  list.setItems(shown, { top });
  drawEmpty(!shown.length);
}

export function draw({ top = false } = {}) {
  syncLayers();
  const tab = currentTab();
  const atHome = tab === "home" && !view.group;
  $("home").hidden = !atHome;
  scroller.hidden = atHome;
  $("group-bar").hidden = !view.group;
  $("list-tools").hidden = tab !== "songs";
  for (const item of $("nav-tabs").children) item.setAttribute("aria-selected", item.dataset.tab === tab);
  if (tab === "songs") return drawSongs(top);
  $("breadcrumbs").hidden = true;
  $("search-clear").hidden = !view.query;
  if (atHome) {
    drawEmpty(!library.tracks.length);
    return drawHome();
  }
  return view.group ? drawGroup(top) : drawGroups(tab === "artists" ? "artist" : "album", top);
}

function drawSongs(top) {
  let files = library.tracks;
  if (view.filter !== "all") files = files.filter((track) => track.kind === view.filter);
  if (view.savedOnly) files = files.filter((track) => isDownloaded(track.path));
  const browsing = !view.flat && !view.query && !view.savedOnly;
  let folders = [];
  if (browsing) ({ folders, files } = openFolder(files, view.folder));
  else files = searchTracks(files, view.query);
  shown = sortTracks(files, ...view.sort.split("-"));
  const search = view.query && hasWorker() && shown.length ? [searchRow()] : [];
  list.setItems([...folders, ...shown, ...search], { top });
  drawEmpty(folders.length + shown.length === 0);
  drawBreadcrumbs(browsing);
  drawControls();
}

function drawEmpty(empty) {
  const box = $("library-empty");
  box.hidden = !empty;
  if (!empty) return;
  const { status, error } = library;
  const [name, title, text, action, run] =
    status === "loading" ? ["loader-circle", "Loading your library", "", null]
      : !hasWorker() && !library.tracks.length ? ["key-round", "Connect your library", "Enter your API key to see your music.", "Open settings", () => openSettings()]
        : error ? ["cloud-off", "Could not load the library", error.message, "Try again", refreshLibrary]
          : !library.tracks.length ? ["music", "Your library is empty", "Download your first song from YouTube.", "Add songs", () => openImport()]
            : view.query && currentTab() === "songs" ? ["search-x", "Not in your library", `No match for "${view.query}".`, "Search YouTube", () => openSearch(view.query)]
              : view.query ? ["search-x", "Nothing found", `No match for "${view.query}".`, "Clear search", clearSearch]
                : currentTab() === "albums" ? ["disc-3", "No albums yet", "Songs show here once they have an album. You can add one with \"Edit details\".", null]
              : view.savedOnly ? ["cloud-download", "Nothing downloaded yet", "Open the menu of a song and choose \"Keep on this device\".", "Show all songs", toggleSaved]
                : ["folder-open", "Nothing here", "No files match this filter.", "Show everything", () => { view.filter = "all"; jumpTo(""); }];
  box.replaceChildren(
    icon(name, `w-9 h-9 text-faint ${name === "loader-circle" ? "animate-spin" : ""}`),
    el("h2", { class: "text-base font-bold text-heading" }, title),
    el("p", { class: "max-w-sm text-xs text-muted" }, text),
    action && el("button", { type: "button", class: "btn btn-primary mt-2", onclick: () => run() }, action) || ""
  );
}

function drawBreadcrumbs(browsing) {
  const nav = $("breadcrumbs");
  nav.hidden = !browsing || !view.folder;
  if (nav.hidden) return;
  const names = view.folder ? view.folder.split("/") : [];
  const crumb = (label, folder, last) => el("button", {
    type: "button", class: `min-h-[28px] shrink-0 rounded px-1.5 hover:bg-hover ${last ? "font-bold text-heading" : ""}`,
    "aria-current": last ? "page" : null, onclick: () => { if (!last) jumpTo(folder); }
  }, label);
  nav.replaceChildren(icon("folder", "w-3.5 h-3.5"), crumb("Library", "", !names.length),
    ...names.flatMap((name, index) => [icon("chevron-right", "w-3 h-3"), crumb(name, names.slice(0, index + 1).join("/"), index === names.length - 1)]));
}

function drawControls() {
  setText($("filter-label"), FILTERS[view.filter]);
  setText($("sort-label"), SORTS[view.sort]);
  for (const item of $("filter-menu").querySelectorAll("[data-filter]")) item.setAttribute("aria-checked", item.dataset.filter === view.filter);
  for (const item of $("sort-menu").querySelectorAll("[data-sort]")) item.setAttribute("aria-checked", item.dataset.sort === view.sort);
  setPressed($("view-btn"), view.flat, view.flat ? "Show folders" : "Show all files in one list");
  setIcon($("view-btn").firstElementChild, view.flat ? "list" : "folder-tree");
  setPressed($("saved-btn"), view.savedOnly);
  $("saved-item").setAttribute("aria-checked", view.savedOnly);
  $("filter-btn").setAttribute("aria-pressed", view.filter !== "all" || view.savedOnly);
  $("search-clear").hidden = !view.query;
}

function drawStatus() {
  const { tracks, status, error } = library;
  const music = tracks.filter((track) => track.kind === "music").length;
  const videos = tracks.filter((track) => track.kind === "video").length;
  const size = tracks.reduce((sum, track) => sum + track.size, 0);
  $("stats").replaceChildren(...[plural(music, "song"), videos && plural(videos, "video"), size && formatBytes(size)].filter(Boolean)
    .flatMap((text, index) => [index ? " · " : "", el("span", {}, text)]));
  $("stats").hidden = !tracks.length;
  $("search").placeholder = tracks.length ? `Search ${plural(tracks.length, "file")}…` : "Search songs…";
  setText($("footer-status"), status === "loading" ? "Updating…" : error ? "Not up to date" : tracks.length ? "Up to date" : "Ready");
  const notice = $("library-notice");
  notice.hidden = !(error && tracks.length);
  setText(notice.firstElementChild, error ? `${error.message} Showing the last saved list.` : "");
}

function clearSearch() {
  setQuery("");
  draw({ top: true });
}

function toggleSaved() {
  view.savedOnly = !view.savedOnly;
  draw({ top: true });
}

let openSettings = () => {};
let openSearch = () => {};
let openImport = () => {};

export function startExplorer(actions) {
  ({ openSettings, openImport, openSearch } = actions);
  $("nav-tabs").addEventListener("click", ({ target }) => {
    const tab = target.closest("[data-tab]")?.dataset.tab;
    if (tab) showTab(tab);
  });
  $("group-back").addEventListener("click", leaveGroup);
  $("group-play").addEventListener("click", () => { if (shown.length) playFrom(shown, shown[0]); });
  $("group-shuffle").addEventListener("click", () => shufflePlay(shown));
  $("search").addEventListener("keydown", ({ key }) => {
    const query = $("search").value.trim();
    if (key === "Enter" && query && hasWorker() && !searchTracks(library.tracks, query).length) openSearch(query);
  });
  attachMenu($("filter-btn"), $("filter-menu"));
  attachMenu($("sort-btn"), $("sort-menu"));
  $("filter-menu").addEventListener("click", ({ target }) => {
    const item = target.closest("[data-filter]");
    if (!item) return;
    view.filter = item.dataset.filter;
    draw({ top: true });
    saveView();
  });
  $("sort-menu").addEventListener("click", ({ target }) => {
    const item = target.closest("[data-sort]");
    if (!item) return;
    view.sort = item.dataset.sort;
    draw({ top: true });
    saveView();
  });
  $("view-btn").addEventListener("click", () => {
    view.flat = !view.flat;
    draw({ top: true });
    saveView();
  });
  $("saved-btn").addEventListener("click", toggleSaved);
  $("saved-item").addEventListener("click", toggleSaved);
  $("search").addEventListener("input", debounce(() => {
    view.query = $("search").value.trim();
    draw({ top: true });
  }, 150));
  $("search-clear").addEventListener("click", () => {
    clearSearch();
    $("search").focus();
  });
  $("library-notice").lastElementChild.addEventListener("click", refreshLibrary);

  rowGestures(scroller, {
    onRight: addToQueue, onLeft: (track) => openPicker([track]), canSwipe: () => !isSelecting(), onLongPress: (track) => pick(track), onMenu: (track) => (isSelecting() ? pick(track) : openMenu(track))
  });
  startSelection({
    files: () => shown,
    everything: () => [...new Set(list.items.filter((item) => !item.run).flatMap((item) => (item.isFolder
      ? library.tracks.filter((track) => track.path.startsWith(`${item.path}/`)) : [item])).map((track) => track.path))],
    redraw: () => list.refresh(),
    reveal: (item) => list.reveal(list.items.indexOf(item))
  });
  for (const node of [scroller, $("home")]) pullToRefresh(node, $("pull"), refreshLibrary);

  libraryChanged.on(() => { draw(); drawStatus(); });
  tagsChanged.on(() => { if (view.group?.type === "mix") draw(); });
  offlineChanged.on(() => (view.savedOnly ? draw() : list.refresh()));
  playlistsChanged.on(() => list.refresh());
  let last = "";
  playerChanged.on(() => {
    const now = `${state.track?.path} ${state.playing}`;
    if (now !== last) list.refresh();
    last = now;
  });
  draw();
  drawStatus();
}
