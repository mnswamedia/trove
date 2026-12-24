import { $, el, icon, setText } from "../lib/dom.js";
import { createStep } from "../lib/back-stack.js";
import { plural, timeAgo } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { TAG_FIELDS } from "../../workers/tags.js";
import { api } from "../services/api.js";
import { songFinder } from "../services/duplicates.js";
import { FINDER_FIELDS, playlistQuery, rankPlaylists, VAGUE } from "../services/finder.js";
import { startIngest } from "../services/ingest.js";
import { library, libraryChanged } from "../services/library.js";
import { songsForRules } from "../services/mixes.js";
import { addToPlaylist, createPlaylist, findPlaylist } from "../services/playlists.js";
import { trusted } from "../services/tags.js";
import { searchTracks } from "../services/tracks.js";
import { shufflePlay } from "../player/player.js";
import { tagText } from "./tags-sheet.js";

/** Finds public playlists on YouTube by tags and words, and saves one with the songs that are ticked. */
const TICKED = 30; // songs to download that are ticked at first
const form = $("finder-form");

let latest = true;
let asked = null; // {tags, text, playlists, status} of the last search
let detail = null; // an opened playlist: {playlist, rows, ticked, savedAs}
let request = null;
let scrolled = 0;

const sheet = createSheet($("finder-sheet"), { onOpen: draw, onClose: () => request?.abort() });
export const openFinder = () => sheet.open();

function read() {
  const tags = Object.fromEntries(FINDER_FIELDS.map((name) => [name, form.elements[name].value]).filter(([, value]) => value));
  return { tags, text: form.elements.text.value.trim() };
}

async function search(event) {
  event?.preventDefault();
  const { tags, text } = read();
  if (!text && !Object.keys(tags).length) return toast("Pick a tag or type something.");
  document.activeElement?.blur?.(); // the keyboard would cover the results
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  const mine = asked = { tags, text, playlists: [], status: { loading: true } };
  draw();
  try {
    const { playlists } = await api("/recommendations/playlists", { params: { q: playlistQuery(tags, text, latest) }, timeout: 45000, signal });
    mine.playlists = rankPlaylists(playlists, latest);
    mine.status = null;
  } catch (err) {
    if (signal.aborted) return undefined;
    mine.status = { error: err };
  }
  if (asked === mine) draw();
  return undefined;
}

/* ---------------------------------------------------------------- Results */

/** Songs here already that fit the tags and the words. */
function fromLibrary({ tags, text }) {
  const rules = { ...tags, order: "random", limit: 1e6 };
  return searchTracks(songsForRules(rules, library.tracks, { tags: trusted }), text).slice(0, 100);
}

const note = (name, text, action) => el("div", { class: "flex flex-col items-center gap-3 py-8 text-center text-sm text-muted" },
  icon(name, `w-6 h-6 ${name === "loader-circle" ? "animate-spin" : ""}`), el("p", { class: "max-w-xs" }, text), action || "");

const thumb = (src) => el("span", { class: "row-cover !h-11 !w-16" }, icon("list-music"),
  /^https:\/\/i\.ytimg\.com\//.test(src || "") && el("img", { src, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }));

function libraryCard() {
  const tracks = fromLibrary(asked);
  if (!tracks.length) return "";
  const name = [...Object.values(asked.tags), asked.text].filter(Boolean).map(tagText).join(" · ");
  return el("div", { class: "card mb-3 flex items-center gap-2 p-2.5" },
    el("div", { class: "min-w-0 flex-1" }, el("p", { class: "text-sm font-semibold text-heading" }, "From your library"), el("p", { class: "text-xs text-faint" }, `${plural(tracks.length, "song")} you already have`)),
    el("button", { type: "button", class: "btn", onclick: () => { createPlaylist(name, tracks); toast(`Saved as "${name}".`); } }, "Save"),
    el("button", { type: "button", class: "btn btn-primary", onclick: () => shufflePlay(tracks) }, icon("play"), "Play"));
}

function playlistRow(playlist, find) {
  const have = playlist.songs.filter((song) => find(song)).length;
  const facts = [plural(playlist.count, "song"), `updated ${timeAgo(playlist.updatedAt)}`, have && `you have ${have}`];
  return el("button", { type: "button", class: "flex w-full items-center gap-3 border-b border-line/60 py-2 text-left hover:bg-hover", onclick: () => openDetail(playlist, find) },
    thumb(playlist.thumbnail),
    el("span", { class: "min-w-0 flex-1" }, el("span", { class: "line-clamp-2 text-sm font-semibold text-heading" }, playlist.title),
      el("span", { class: "block truncate text-xs text-faint" }, playlist.channel), el("span", { class: "block truncate text-xs text-faint" }, facts.filter(Boolean).join(" · "))),
    icon("chevron-right"));
}

function results() {
  if (!asked) return [el("p", { class: "hint py-6 text-center" }, "Finds public playlists on YouTube. You see the songs before anything is saved or downloaded.")];
  const { status, playlists } = asked;
  const find = songFinder(library.tracks);
  return [libraryCard(), ...(status?.loading ? [note("loader-circle", "Looking for playlists on YouTube…")]
    : status?.error ? [note("circle-alert", status.error.message, el("button", { type: "button", class: "btn", onclick: () => search() }, "Try again"))]
      : !playlists.length ? [note("search-x", "No playlist found. Try fewer tags.")] : playlists.map((playlist) => playlistRow(playlist, find)))];
}

/* --------------------------------------------------------------- Playlist */

function openDetail(playlist, find) {
  const trashed = songFinder(library.trash);
  const seen = new Set();
  const rows = playlist.songs.map((song) => {
    const owned = find(song);
    return { song, owned, trashed: !owned && Boolean(trashed(song)) };
  }).filter(({ song, owned }) => { // two uploads of the same song are one song here
    const key = owned?.path || song.id;
    return !seen.has(key) && seen.add(key);
  });
  const missing = rows.filter((row) => !row.owned && !row.trashed).slice(0, TICKED);
  detail = { playlist, rows, ticked: new Set([...rows.filter((row) => row.owned), ...missing].map((row) => row.song.id)), savedAs: "" };
  $("finder-name").value = playlist.title.slice(0, 200);
  $("finder-name").disabled = false;
  scrolled = $("finder-body").scrollTop;
  draw();
  $("finder-body").scrollTop = 0;
  inside.open();
}

function songRow({ song, owned, trashed }) {
  const { ticked } = detail;
  return el("div", { class: "flex items-center gap-2 border-b border-line/60 py-1.5" },
    el("label", { class: "flex min-w-0 flex-1 cursor-pointer items-center gap-3" },
      el("input", {
        type: "checkbox", class: "h-5 w-5 shrink-0 accent-accent", "aria-label": `Select ${song.title}`, checked: ticked.has(song.id), disabled: trashed,
        onchange: ({ target }) => { ticked[target.checked ? "add" : "delete"](song.id); drawFoot(); }
      }),
      thumb(song.thumbnail),
      el("span", { class: "min-w-0 flex-1" }, el("span", { class: "block truncate text-sm font-semibold text-heading" }, owned?.title || song.title),
        el("span", { class: "block truncate text-xs text-faint" }, [owned && el("span", { class: "font-semibold text-good" }, "You have it"), trashed && "In the trash", owned?.artist || song.channel, song.duration]
          .filter(Boolean).flatMap((part, i) => (i ? [" · ", part] : [part]))))),
    el("a", { class: "btn-icon", href: `https://www.youtube.com/watch?v=${encodeURIComponent(song.id)}`, target: "_blank", rel: "noopener", title: "Open on YouTube", "aria-label": `Open ${song.title} on YouTube` }, icon("external-link")));
}

const chosen = () => {
  const rows = detail.rows.filter((row) => detail.ticked.has(row.song.id));
  return { owned: rows.filter((row) => row.owned).map((row) => row.owned), missing: rows.filter((row) => !row.owned).map((row) => row.song) };
};

function drawFoot() {
  $("finder-foot").hidden = !detail;
  if (!detail) return;
  const { owned, missing } = chosen();
  setText($("finder-count"), [owned.length && `${owned.length} you have`, missing.length && `${missing.length} to download`].filter(Boolean).join(", ") || "Nothing is ticked");
  setText($("finder-all"), detail.rows.every((row) => row.trashed || detail.ticked.has(row.song.id)) ? "Untick all" : "Tick all");
  $("finder-save").disabled = !owned.length && !missing.length;
}

function draw() {
  if (!sheet.isOpen) return;
  form.hidden = Boolean(detail);
  $("finder-back").hidden = !detail;
  setText($("finder-title"), detail ? detail.playlist.title : "Find a playlist");
  setText($("finder-subtitle"), !detail ? "Public playlists on YouTube"
    : [detail.playlist.channel, detail.playlist.count > detail.playlist.songs.length ? `${detail.rows.length} of ${plural(detail.playlist.count, "song")} can be saved` : plural(detail.rows.length, "song")].join(" · "));
  $("finder-list").replaceChildren(...(detail ? detail.rows.map(songRow) : results()));
  drawFoot();
}

const inside = createStep(() => {
  detail = null;
  draw();
  $("finder-body").scrollTop = scrolled;
});

/** The songs that are here go into a new playlist at once. The runner adds the others when they have arrived. */
async function save(event) {
  event.preventDefault();
  const { owned, missing } = chosen();
  const name = $("finder-name").value.trim() || detail.playlist.title;
  const mine = detail;
  const button = $("finder-save");
  button.disabled = true;
  try {
    // After a download that did not start, trying again goes on with the same playlist.
    if (mine.savedAs && findPlaylist(mine.savedAs)) addToPlaylist(mine.savedAs, owned);
    else mine.savedAs = createPlaylist(name, owned);
    if (missing.length) await startIngest(missing.map((song) => `https://www.youtube.com/watch?v=${song.id}`), { playlistId: mine.savedAs });
    sheet.close();
    toast(missing.length ? `Saved "${name}". ${plural(missing.length, "song")} will follow, see Activity.` : `Saved "${name}".`, { duration: 5000 });
  } catch (err) {
    $("finder-name").disabled = true; // it exists under this name now
    toast(`The playlist is saved, but the download did not start. ${err.message}`, { duration: 8000 });
  } finally {
    button.disabled = false;
  }
}

export function startFinder() {
  $("finder-tags").append(...FINDER_FIELDS.map((name) => {
    const { label, values } = TAG_FIELDS[name];
    return el("select", { name, class: "input", "aria-label": label }, el("option", { value: "" }, label), values.filter((value) => !VAGUE.has(value)).map((value) => el("option", { value }, tagText(value))));
  }));
  form.addEventListener("submit", search);
  $("finder-age").addEventListener("click", ({ target }) => {
    const age = target.closest("[data-age]")?.dataset.age;
    if (!age) return;
    latest = age === "latest";
    for (const item of $("finder-age").children) item.setAttribute("aria-pressed", item.dataset.age === age);
  });
  $("finder-back").addEventListener("click", inside.close);
  $("finder-all").addEventListener("click", () => {
    const rows = detail.rows.filter((row) => !row.trashed);
    const all = rows.every((row) => detail.ticked.has(row.song.id));
    detail.ticked = new Set(all ? [] : rows.map((row) => row.song.id));
    draw();
  });
  $("finder-foot").addEventListener("submit", save);
  libraryChanged.on(() => { if (!detail) draw(); });
}
