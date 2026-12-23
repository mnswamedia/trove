import { $, el, icon, setText } from "../lib/dom.js";
import { formatBytes, formatTime, plural, timeAgo } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { hasWorker } from "../services/api.js";
import { ingest, ingestChanged, isActive, loadHistory, loadRun, startIngest, stopRun, watchIngest } from "../services/ingest.js";
import { library, refreshLibrary } from "../services/library.js";
import { playFrom } from "../player/player.js";
import { confirmAction } from "./confirm.js";

const STAGES = ["Waiting", "Preparing", "Downloading", "Done"];
const PREPARING = new Set(["setup", "network", "expanding"]);
const FILTERS = { all: "All", active: "Active", succeeded: "Added", left: "Not started", skipped: "Skipped", failed: "Failed" };
const LOOK = {
  pending: ["clock", "Waiting", "text-faint"],
  downloading: ["loader-circle", "Downloading", "text-busy"],
  succeeded: ["circle-check", "Added", "text-good"],
  skipped_archive: ["circle-minus", "Already in your library", "text-faint"],
  skipped_filter: ["circle-minus", "Skipped: Short, live or too large", "text-faint"],
  skipped_unavailable: ["circle-minus", "Not available on YouTube", "text-faint"],
  not_started: ["clock", "Not started", "text-faint"],
  failed: ["circle-x", "Failed", "text-bad"]
};
const QUIET_MS = 120000;

let filter = "all";
let history = [];
let chosen = null; // an older run the user picked: {run, items}
let stopWatching = null;
let clock = 0;
let error = null;
let openImport = () => {};

const sheet = createSheet($("activity-sheet"), {
  onOpen() {
    stopWatching ||= watchIngest();
    clearInterval(clock);
    clock = setInterval(() => { if (isActive(shown().run)) drawTimes(); }, 1000);
    chosen = null;
    filter = "all";
    draw();
    readHistory();
  },
  onClose() {
    stopWatching?.();
    stopWatching = null;
    clearInterval(clock);
  }
});
export const openActivity = () => sheet.open();

const shown = () => chosen || ingest;

async function readHistory() {
  if (!hasWorker()) return;
  try {
    history = await loadHistory();
    error = null;
  } catch (err) {
    error = err;
  }
  draw();
}

function stageOf(run) {
  if (!isActive(run)) return 3;
  if (run.status === "queued") return 0;
  return PREPARING.has(run.phase) ? 1 : 2;
}

const groupOf = (item) => (item.status === "not_started" ? "left" : item.status.startsWith("skipped") ? "skipped" : item.status === "pending" || item.status === "downloading" ? "active" : item.status);

let times = {};
function drawTimes() {
  const { run } = shown();
  if (!run || !times.elapsed) return;
  times.elapsed.textContent = formatTime(((run.ended_at || Date.now()) - run.created_at) / 1000);
  times.quiet.hidden = !isActive(run) || run.status === "queued" || Date.now() - (run.meta?.last_telemetry_at || run.updated_at || run.created_at) < QUIET_MS;
}

function draw() {
  for (const dot of document.querySelectorAll("[data-ingest-dot]")) dot.hidden = !isActive(ingest.run);
  if (!sheet.isOpen) return;
  const { run, items } = shown();
  const body = $("activity-body");
  const { usage } = ingest;
  setText($("activity-subtitle"), usage ? `${usage.minutes_used} of ${usage.minutes_limit} GitHub minutes this month` : "Downloads on GitHub Actions");
  if (!run) {
    const problem = error || ingest.error;
    times = {};
    body.replaceChildren(el("div", { class: "flex flex-col items-center gap-3 py-12 text-center text-sm text-muted" },
      icon("activity", "w-8 h-8 text-faint"),
      el("p", { class: "max-w-xs" }, !hasWorker() ? "Add the Worker in Settings to download songs." : problem ? problem.message : "No downloads yet."),
      hasWorker() && !problem && el("button", { type: "button", class: "btn btn-primary", onclick: () => openImport() }, "Download songs")));
    return;
  }
  const top = body.scrollTop;
  const problem = chosen ? "" : ingest.error?.message;
  const parts = [
    keep("picker", [run.id, history.map((item) => [item.id, item.status])], () => picker(run)),
    problem && el("p", { class: "notice mb-3" }, problem),
    keep("summary", [run, items.map(groupOf)], () => summary(run, items)),
    keep("filters", [filter, items.map(groupOf)], () => filters(items)),
    keep("list", [run.id, filter, items, library.tracks.length], () => itemList(items))
  ].filter(Boolean);
  if (parts.length !== body.children.length || parts.some((part, index) => part !== body.children[index])) {
    body.replaceChildren(...parts);
    body.scrollTop = top;
  }
  drawTimes();
}

/** Builds a part again only when what it shows has changed. Updates arrive every few seconds. */
const kept = new Map();
function keep(name, shows, build) {
  const key = JSON.stringify(shows);
  if (kept.get(name)?.key !== key) kept.set(name, { key, node: build() });
  return kept.get(name).node;
}

function picker(run) {
  if (history.length < 2) return null;
  const known = history.some((item) => item.id === run.id) ? history : [run, ...history];
  const select = el("select", { class: "input mb-3", "aria-label": "Choose a download", onchange: (event) => pick(event.target.value) },
    known.map((item) => el("option", { value: item.id }, `${timeAgo(item.created_at)} · ${plural(item.total_tracks, "song")} · ${isActive(item) ? "running" : { completed: "done", cancelled: "stopped" }[item.status] || item.status}`)));
  select.value = run.id;
  return select;
}

async function pick(id) {
  if (id === ingest.run?.id) chosen = null;
  else {
    try {
      chosen = await loadRun(id);
    } catch (err) {
      toast(err.message);
    }
  }
  filter = "all";
  draw();
}

function summary(run, items) {
  const stage = stageOf(run);
  const failed = run.status === "failed";
  const stopped = run.status === "cancelled";
  const again = isActive(run) ? [] : items.filter((item) => item.status === "failed" || item.status === "not_started");
  const finished = run.succeeded_tracks + run.failed_tracks + (run.skipped_tracks || 0);
  const percent = run.total_tracks ? Math.min(100, Math.round((finished / run.total_tracks) * 100)) : 0;
  const elapsed = el("span", { class: "font-mono text-xs text-muted" });
  const { meta = {} } = run;
  const badges = [
    meta.warp_active && "WARP network", meta.uploaded_media && `${plural(Number(meta.uploaded_media), "file")} uploaded`,
    meta.target_playlist_name && `To "${meta.target_playlist_name}"`
  ].filter(Boolean);
  const quiet = el("p", { class: "text-xs text-busy", hidden: true }, "No news for two minutes. A long video can take a while. A stuck run ends by itself, or you can stop it here.");
  times = { elapsed, quiet };
  return el("section", { class: "card flex flex-col gap-3 p-4" },
    el("div", { class: "flex items-center justify-between gap-2" },
      el("p", { class: `text-sm font-bold ${failed ? "text-bad" : "text-heading"}` }, failed ? "Stopped with an error" : stopped ? "Stopped" : STAGES[stage]), elapsed),
    el("ol", { class: "flex gap-1", "aria-label": "Progress" }, STAGES.map((name, index) =>
      el("li", { class: `h-1.5 flex-1 rounded-full ${index > stage ? "bg-track" : failed ? "bg-bad" : index === stage && stage < 3 ? "animate-pulse bg-busy" : stopped ? "bg-faint" : "bg-good"}`, title: name, "aria-current": index === stage ? "step" : null }))),
    run.phase_detail && el("p", { class: "break-words text-xs text-muted" }, run.phase_detail),
    el("p", { class: "text-xs text-faint" }, [`${finished} of ${run.total_tracks} (${percent}%)`, `${run.succeeded_tracks} added`, run.skipped_tracks && `${run.skipped_tracks} skipped`, run.failed_tracks && `${run.failed_tracks} failed`].filter(Boolean).join(" · ")),
    quiet,
    badges.length > 0 && el("div", { class: "flex flex-wrap gap-1.5" }, badges.map((text) => el("span", { class: "pill block max-w-full truncate bg-raised" }, text))),
    el("div", { class: "flex flex-wrap gap-2" },
      again.length > 0 && el("button", { type: "button", class: "btn btn-primary", onclick: () => retry(again) }, icon("rotate-ccw"), again.some((item) => item.status === "failed") ? `Try ${again.length} again` : `Download the other ${again.length}`),
      isActive(run) && el("button", { type: "button", class: "btn btn-danger", onclick: () => stop(run) }, icon("circle-stop"), "Stop"),
      el("button", { type: "button", class: "btn", onclick: () => refreshLibrary().then(() => toast(library.error ? library.error.message : "The library is up to date.")) }, icon("refresh-cw"), "Refresh library"),
      run.github_url && el("a", { class: "btn", href: run.github_url, target: "_blank", rel: "noopener" }, icon("external-link"), "GitHub")));
}

function filters(items) {
  if (items.length < 2) return null;
  const counts = { all: items.length };
  for (const item of items) counts[groupOf(item)] = (counts[groupOf(item)] || 0) + 1;
  return el("div", { class: "no-scrollbar my-3 flex gap-1.5 overflow-x-auto", role: "group", "aria-label": "Show" }, Object.entries(FILTERS).filter(([name]) => counts[name]).map(([name, label]) =>
    el("button", { type: "button", class: "btn-tool shrink-0", "aria-pressed": String(filter === name), onclick: () => { filter = name; draw(); } }, `${label} ${counts[name]}`)));
}

let rows = new Map();
function itemList(items) {
  const next = new Map();
  const nodes = items.filter((item) => filter === "all" || groupOf(item) === filter).slice(0, 500).map((item) => {
    const key = JSON.stringify([item, library.byVideoId.has(item.song_id)]);
    const node = rows.get(key) || itemRow(item);
    next.set(key, node);
    return node;
  });
  rows = next;
  return el("ul", { class: "mt-2" }, nodes);
}

function itemRow(item) {
  const [name, label, color] = LOOK[item.status] || LOOK.pending;
  const track = library.byVideoId.get(item.song_id);
  const detail = item.status === "failed" ? item.error || label : [label, item.size_bytes > 0 && formatBytes(item.size_bytes)].filter(Boolean).join(" · ");
  return el("li", { class: "flex items-center gap-3 border-b border-line/60 py-2" },
    icon(name, `w-4 h-4 ${color} ${item.status === "downloading" ? "animate-spin" : ""}`),
    el("div", { class: "min-w-0 flex-1" },
      el("p", { class: "truncate text-sm font-semibold text-heading" }, track?.title || item.title || item.url),
      el("p", { class: `break-words text-xs ${item.status === "failed" ? "text-bad" : "text-faint"}` }, detail)),
    track && el("button", { type: "button", class: "btn-icon", title: "Play", "aria-label": `Play ${track.title}`, onclick: () => playFrom([track], track) }, icon("play")));
}

async function retry(items) {
  const { run } = shown();
  const targets = items.slice(0, 500).map((item) => item.url); // the most the Worker takes at once
  try {
    await startIngest(targets, { format: run.format === "mp4" ? "mp4" : "m4a", playlistId: run.meta?.target_playlist_id || "" });
    chosen = null;
    toast(`Downloading ${plural(targets.length, "song")}.`);
    readHistory();
  } catch (err) {
    toast(err.message, { duration: 5000 });
  }
}

async function stop(run) {
  if (!await confirmAction("Stop this download?", "The job on GitHub is stopped too. Songs that were already added stay. You can download the others later.", "Stop")) return;
  try {
    await stopRun(run.id);
    readHistory();
  } catch (err) {
    toast(err.message);
  }
}

export function startActivity(actions) {
  ({ openImport } = actions);
  ingestChanged.on(draw);
}
