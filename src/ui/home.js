import { $, el, icon } from "../lib/dom.js";
import { formatTime, plural, timeAgo } from "../lib/format.js";
import { hasWorker } from "../services/api.js";
import { showCover } from "../services/covers.js";
import { library, libraryChanged, trackFor } from "../services/library.js";
import { groupSongs, moodMixes, songsForRules } from "../services/mixes.js";
import { FAVORITES, itemsOf, playlistsChanged, smartPlaylists, userPlaylists } from "../services/playlists.js";
import { stats, statsChanged } from "../services/stats.js";
import { tagsChanged, trusted } from "../services/tags.js";
import { acceptOffer, offer, offerChanged } from "../player/handoff.js";
import { playFrom, shufflePlay } from "../player/player.js";
import { openTrackMenu } from "./track-menu.js";

const home = $("home");
const SHELF = 15;
let actions = {}; // openArtist, openFinder, openMix, openPlaylist, showSongs
let shown = ""; // what is drawn, so nothing flickers when it did not change

function cover(track, symbol = "music", round = false) {
  const img = el("img", { alt: "", hidden: true, decoding: "async" });
  const box = el("span", { class: `card-cover ${round ? "rounded-full" : "rounded-xl"}` }, icon(symbol, "w-7 h-7"), img);
  if (track?.cover) queueMicrotask(() => showCover(img, track));
  return box;
}

const card = ({ title, text, onclick, menu, picture }) => el("button", {
  type: "button", class: "home-card", onclick, oncontextmenu: menu && ((event) => { event.preventDefault(); menu(); })
}, picture, el("span", { class: "mt-1.5 block w-full truncate text-xs font-semibold text-heading" }, title), el("span", { class: "block w-full truncate text-[11px] text-faint" }, text));

/** A row of cards. With a mouse it has arrows. The keyboard needs none, because it moves from card to card. */
function shelf(title, cards) {
  if (!cards.length) return null;
  const row = el("div", { class: "shelf no-scrollbar" }, cards);
  const arrow = (name, label, side, direction) => el("button", {
    type: "button", class: `shelf-arrow ${side}`, tabIndex: -1, hidden: true, title: label, "aria-label": `${label}: ${title}`,
    onclick: () => row.scrollBy({ left: direction * row.clientWidth * 0.8, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })
  }, icon(name, "w-5 h-5"));
  const back = arrow("chevron-left", "Scroll back", "left-2", -1);
  const on = arrow("chevron-right", "Scroll on", "right-2", 1);
  const update = () => {
    back.hidden = row.scrollLeft < 2;
    on.hidden = row.scrollLeft + row.clientWidth > row.scrollWidth - 2;
  };
  row.addEventListener("scroll", update, { passive: true });
  new ResizeObserver(update).observe(row);
  return el("section", { "aria-label": title }, el("h2", { class: "section-title px-3 sm:px-4" }, title), el("div", { class: "shelf-box relative" }, row, back, on));
}

const songShelf = (title, tracks) => shelf(title, tracks.map((track) => {
  const play = () => playFrom(tracks, track);
  return card({ title: track.title, text: track.artist || (track.duration ? formatTime(track.duration) : " "), picture: cover(track), onclick: play, menu: () => openTrackMenu(track, { onPlay: play }) });
}));

function contents() {
  const { tracks } = library;
  const context = { stats };
  const pick = (rules) => songsForRules({ limit: SHELF, ...rules }, tracks, context);
  const plays = (track) => stats.songs.get(track.path)?.plays || 0;
  const artists = groupSongs(tracks.filter(plays), "artist")
    .map((group) => ({ ...group, plays: group.tracks.reduce((sum, track) => sum + plays(track), 0) }))
    .sort((a, b) => b.plays - a.plays).slice(0, SHELF);
  return {
    recent: pick({ played: "recent", days: 3650, order: "plays", limit: 1e6 })
      .sort((a, b) => stats.songs.get(b.path).last - stats.songs.get(a.path).last).slice(0, SHELF),
    added: pick({ order: "newest" }),
    often: pick({ played: "often", order: "plays" }),
    forgotten: pick({ played: "notRecent", days: 30, order: "oldest", limit: 1e6 }).filter((track) => plays(track) > 1).slice(0, SHELF),
    artists,
    mixes: moodMixes(tracks, { tags: trusted }),
    playlists: [...userPlaylists(), ...smartPlaylists()].map(({ id, name }) => ({ id, name, items: itemsOf(id) }))
  };
}

export function drawHome() {
  if (home.hidden) return;
  const { recent, added, often, forgotten, artists, mixes, playlists } = contents();
  const next = JSON.stringify([offer, library.tracks.length, itemsOf(FAVORITES).length,
    [recent, added, often, forgotten].map((list) => list.map((track) => [track.path, track.title, track.artist, track.cover])),
    artists.map((group) => [group.key, group.cover]), mixes.map(({ name, tracks }) => [name, tracks.length, tracks[0].path]), playlists.map(({ id, name, items }) => [id, name, items.length, items[0]?.path])]);
  if (next === shown) return;
  shown = next;
  const { scrollTop } = home;
  const music = library.tracks.filter((track) => track.kind === "music");
  const liked = itemsOf(FAVORITES).map(trackFor).filter((track) => !track.missing);
  home.replaceChildren(...[
    offer && el("div", { class: "card mx-3 flex items-center gap-3 p-2.5 sm:mx-4" },
      el("span", { class: "hidden shrink-0 xs:block" }, cover(offer.track)), el("div", { class: "min-w-0 flex-1" },
        el("p", { class: "truncate text-[11px] text-faint" }, `On your ${offer.name}, ${timeAgo(offer.updatedAt)}`),
        el("p", { class: "truncate text-sm font-semibold text-heading" }, offer.track.title),
        el("p", { class: "truncate text-xs text-muted" }, `Stopped at ${formatTime(offer.position)}`)),
      el("button", { type: "button", class: "btn btn-primary shrink-0", onclick: acceptOffer }, icon("play"), "Continue")),
    music.length > 0 && el("div", { class: "flex flex-wrap gap-2 px-3 sm:px-4" },
      el("button", { type: "button", class: "btn", onclick: () => shufflePlay(music) }, icon("shuffle"), "Shuffle all"),
      liked.length > 0 && el("button", { type: "button", class: "btn", onclick: () => shufflePlay(liked) }, icon("heart"), "Liked songs"),
      el("button", { type: "button", class: "btn", onclick: actions.showSongs }, icon("music"), "All songs"),
      hasWorker() && el("button", { type: "button", class: "btn", onclick: actions.openFinder }, icon("list-plus"), "Find a playlist")),
    songShelf("Continue listening", recent),
    shelf("Your mixes", mixes.map(({ name, tracks }) => card({
      title: name, text: plural(tracks.length, "song"), picture: cover(tracks.find((track) => track.cover), "sparkles"), onclick: () => actions.openMix(name)
    }))),
    songShelf("Recently added", added),
    songShelf("Most played", often),
    songShelf("Not played in a while", forgotten),
    shelf("Your artists", artists.map((group) => card({
      title: group.name, text: plural(group.tracks.length, "song"), picture: cover(group, "user", true), onclick: () => actions.openArtist(group.name)
    }))),
    shelf("Your playlists", playlists.map(({ id, name, items }) => card({
      title: name, text: plural(items.length, "song"), picture: cover(items[0] && trackFor(items[0]), "list-music"), onclick: () => actions.openPlaylist(id)
    })))
  ].filter(Boolean));
  home.scrollTop = scrollTop;
}

export function startHome(options) {
  actions = options;
  for (const source of [libraryChanged, statsChanged, tagsChanged, playlistsChanged, offerChanged]) source.on(drawHome);
}
