import { $, el, icon, setIcon, setSlider, setText } from "../lib/dom.js";
import { formatBytes, plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { api, hasWorker } from "../services/api.js";
import { clearCovers } from "../services/covers.js";
import * as db from "../services/db.js";
import { checkIngest, startIngest } from "../services/ingest.js";
import { forgetLibrary, library, refreshLibrary } from "../services/library.js";
import { offlineChanged, offlineUsage, removeAllOffline, removeKind, trimAutomaticCopies } from "../services/offline.js";
import { forgetKept } from "../services/keep.js";
import { exportPlaylists, importPlaylists, sync } from "../services/playlists.js";
import { cleanWorkerUrl, dropLegacySecrets, hasLegacySecrets, saveSettings, settings, shareAccount } from "../services/settings.js";
import { sendListens } from "../services/listens.js";
import { stopPlayer } from "../player/player.js";
import { confirmAction } from "./confirm.js";

const sheet = createSheet($("settings-sheet"), {
  from: "top",
  onOpen() {
    fill();
    drawStorage();
    drawStats();
  }
});
export const openSettings = () => sheet.open();

function fill() {
  $("set-worker").value = settings.workerUrl;
  $("set-key").value = settings.workerKey;
  $("set-normalize").checked = settings.normalize;
  $("set-crossfade").value = settings.crossfade;
  $("set-endless").checked = settings.endless;
  $("set-start").value = settings.startTab;
  $("set-autosave").checked = settings.autoSave;
  setSlider($("set-limit"), settings.autoSaveLimitMb);
  drawLimit();
  $("account-status").hidden = true;
}

const drawLimit = () => setText($("set-limit-label"), formatBytes(Number($("set-limit").value) * 1024 ** 2));

async function saveAccount(event) {
  event.preventDefault();
  let workerUrl;
  try {
    workerUrl = cleanWorkerUrl($("set-worker").value);
  } catch (_) {
    return showStatus([["The Worker address is not a valid link.", false]]);
  }
  const next = { workerUrl, workerKey: $("set-key").value.trim() };
  const newLibrary = Boolean(settings.workerUrl) && workerUrl !== settings.workerUrl;
  if (newLibrary && offlineUsage().downloads && !await confirmAction("Switch library?", "The songs you downloaded belong to the current library. They will be removed from this device.", "Switch")) return undefined;

  const button = $("account-save");
  button.disabled = true;
  setText(button, "Checking…");
  try {
    if (newLibrary) {
      stopPlayer();
      await Promise.all([forgetLibrary(), removeAllOffline(), clearCovers()]);
      await forgetKept();
    }
    saveSettings(next);
    $("set-worker").value = workerUrl;
    await shareAccount();
    const [worker] = await Promise.all([checkWorker(), refreshLibrary()]);
    showStatus([
      library.error ? [library.error.message, false] : [`Library: ${plural(library.tracks.length, "file")} found.`, true],
      ...worker
    ]);
    sync();
    sendListens();
    checkIngest();
  } finally {
    button.disabled = false;
    setText(button, "Save and check");
  }
  return undefined;
}

async function checkWorker() {
  if (!hasWorker()) return settings.workerUrl || settings.workerKey ? [["Enter both the address and your API key.", false]] : [];
  try {
    const health = await api("/health");
    dropLegacySecrets(health);
    return [
      ["Worker: connected.", true],
      ...(health.library ? [] : [["The Worker has no HF_TOKEN secret, so it cannot open your library.", false]]),
      ...(health.github ? [] : [["The Worker has no GH_TOKEN secret, so downloads cannot start.", false]]),
      ...(health.gemini ? [] : [["The Worker has no GEMINI_API_KEY secret, so AI lyrics are off.", false]]),
      ...(health.youtube ? [] : [["The Worker has no YOUTUBE_API_KEY secret, so YouTube search is off.", false]])
    ];
  } catch (err) {
    return [[`Worker: ${err.message}`, false]];
  }
}

function showStatus(rows) {
  const box = $("account-status");
  box.hidden = false;
  box.replaceChildren(...rows.map(([text, good]) => el("p", { class: `flex items-center gap-2 py-0.5 ${good ? "text-good" : "text-bad"}` }, icon(good ? "circle-check" : "circle-alert", "w-3.5 h-3.5"), text)));
}

/** Old versions kept Hugging Face, GitHub and Gemini keys here. Remove them once the Worker has its own. */
export async function checkLegacySecrets() {
  if (hasWorker() && hasLegacySecrets()) await api("/health").then(dropLegacySecrets).catch(() => {});
}

function drawStorage() {
  const { downloads, downloadBytes, automatic, automaticBytes } = offlineUsage();
  const row = (title, text, label, run, enabled = true) => el("div", { class: "flex items-center justify-between gap-3 p-3" },
    el("div", { class: "min-w-0" }, el("p", { class: "label" }, title), el("p", { class: "hint" }, text)),
    el("button", { type: "button", class: "btn shrink-0", disabled: !enabled, onclick: run }, label));
  $("storage-actions").replaceChildren(
    row("Songs you downloaded", `${plural(downloads, "song")}, ${formatBytes(downloadBytes)}`, "Remove", async () => {
      if (await confirmAction("Remove downloads?", `${plural(downloads, "song")} will be removed from this device. They stay in your library. Playlists are no longer kept here.`, "Remove")) await remove(false);
    }, downloads > 0),
    row("Songs kept after listening", `${plural(automatic, "song")}, ${formatBytes(automaticBytes)}`, "Clear", () => remove(true), automatic > 0),
    row("Covers and lyrics", "They load again when needed.", "Clear", async () => {
      await Promise.all([clearCovers(), db.clear("lyrics")]);
      toast("Covers and lyrics cleared.");
    }),
    row("Song list", "Reads titles and covers again from the files, if the list is damaged.", "Rebuild", rebuildList, hasWorker()),
    row("API key on this device", "Signs this device out. Nothing is deleted online.", "Sign out", signOut)
  );
}

async function remove(automatic) {
  await removeKind(automatic);
  if (!automatic) await forgetKept();
  toast("Removed from this device.");
}

async function signOut() {
  if (!await confirmAction("Sign out?", "Your API key, saved songs and the library list are removed from this device. Everything online stays.", "Sign out")) return;
  await sync();
  stopPlayer();
  await Promise.all([db.clear("kv"), db.clear("lyrics"), removeAllOffline(), clearCovers()]);
  for (const key of Object.keys(localStorage)) if (key.startsWith("trove_") && key !== "trove_theme") localStorage.removeItem(key);
  location.reload();
}

async function rebuildList() {
  if (!await confirmAction("Rebuild the song list?", "A job on GitHub reads every file and writes a new list. This can take a few minutes. A backup of the old list is kept.", "Rebuild")) return;
  try {
    await startIngest([], { backfill: true });
    toast("Rebuilding the song list. See Activity.");
  } catch (err) {
    toast(err.message, { duration: 5000 });
  }
}

async function drawStats() {
  if (!hasWorker()) return;
  const stats = await api("/metrics/summary").catch(() => null);
  $("stats-section").hidden = !stats?.plays;
  if (!stats?.plays) return;
  const hours = Math.round(stats.seconds / 3600);
  $("stats-body").replaceChildren(
    el("p", { class: "mb-2" }, `${plural(stats.plays, "play")} of ${plural(stats.tracks, "song")}, ${plural(hours, "hour")} in total${stats.peakHour === null ? "" : `. Mostly around ${String(stats.peakHour).padStart(2, "0")}:00`}.`),
    el("ol", { class: "list-inside list-decimal space-y-1" }, stats.mostPlayed.slice(0, 5).map((song) =>
      el("li", { class: "truncate" }, `${song.title || song.path} (${plural(song.play_count, "play")})`)))
  );
}

function downloadBackup() {
  const url = URL.createObjectURL(new Blob([exportPlaylists()], { type: "application/json" }));
  el("a", { href: url, download: `trove-playlists-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function startSettings() {
  $("account-form").addEventListener("submit", saveAccount);
  for (const button of document.querySelectorAll("[data-reveal]")) {
    button.addEventListener("click", () => {
      const input = $(button.dataset.reveal);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      setIcon(button.firstElementChild, show ? "eye-off" : "eye");
    });
  }
  $("set-normalize").addEventListener("change", ({ target }) => saveSettings({ normalize: target.checked }));
  $("set-crossfade").addEventListener("change", ({ target }) => saveSettings({ crossfade: Number(target.value) }));
  $("set-endless").addEventListener("change", ({ target }) => saveSettings({ endless: target.checked }));
  $("set-start").addEventListener("change", ({ target }) => saveSettings({ startTab: target.value }));
  $("set-autosave").addEventListener("change", ({ target }) => saveSettings({ autoSave: target.checked }));
  $("set-limit").addEventListener("input", ({ target }) => { setSlider(target, target.value); drawLimit(); });
  $("set-limit").addEventListener("change", ({ target }) => {
    saveSettings({ autoSaveLimitMb: Number(target.value) });
    trimAutomaticCopies();
  });
  $("export-btn").addEventListener("click", downloadBackup);
  $("restore-btn").addEventListener("click", () => $("restore-file").click());
  $("restore-file").addEventListener("change", async ({ target }) => {
    const [file] = target.files;
    target.value = "";
    if (!file) return;
    try {
      toast(`${plural(importPlaylists(await file.text()), "playlist")} restored.`);
    } catch (err) {
      toast(err instanceof SyntaxError ? "This file cannot be read." : err.message);
    }
  });
  offlineChanged.on(() => { if (sheet.isOpen) drawStorage(); });
}
