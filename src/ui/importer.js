import { $, el, setText } from "../lib/dom.js";
import { plural } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { hasWorker } from "../services/api.js";
import { startIngest } from "../services/ingest.js";
import { findLinks } from "../services/links.js";
import { createPlaylist, userPlaylists } from "../services/playlists.js";

const NEW = "__new__";
let format = "m4a";
let openActivity = () => {};
let openSettings = () => {};

const sheet = createSheet($("import-sheet"), {
  onOpen({ text, playlistId = "" } = {}) {
    if (text !== undefined) $("import-links").value = text;
    $("import-playlist").replaceChildren(
      el("option", { value: "" }, "No playlist"),
      ...userPlaylists().map((playlist) => el("option", { value: playlist.id }, playlist.name)),
      el("option", { value: NEW }, "New playlist…")
    );
    $("import-playlist").value = playlistId;
    showError(null);
    drawPlaylist();
    drawCount();
    if (!text && matchMedia("(pointer: fine)").matches) $("import-links").focus(); // on phones the keyboard would cover the form
  }
});
export const openImport = sheet.open;

const drawPlaylist = () => {
  const isNew = $("import-playlist").value === NEW;
  $("import-new-playlist").hidden = !isNew;
  $("import-new-playlist").required = isNew;
};

function drawCount() {
  const { length } = findLinks($("import-links").value);
  setText($("import-count"), length ? `${plural(length, "link")} found.` : "Links can point to a song, a video or a whole playlist.");
}

function showError(err) {
  const box = $("import-error");
  box.hidden = !err;
  if (!err) return;
  box.replaceChildren(err.message, " ");
  if (!hasWorker() || err.status === 401) {
    box.append(el("button", { type: "button", class: "font-bold underline", onclick: () => { sheet.close(); openSettings(); } }, "Open settings"));
  }
}

function addLinks(text, problem) {
  const links = findLinks(text);
  showError(links.length ? null : new Error(problem));
  $("import-links").value = [...new Set([...findLinks($("import-links").value), ...links])].join("\n");
  drawCount();
}

async function submit(event) {
  event.preventDefault();
  const targets = findLinks($("import-links").value);
  if (!targets.length) return showError(new Error("Paste at least one link first."));
  const button = $("import-submit");
  button.disabled = true;
  setText(button.lastElementChild, "Starting…");
  showError(null);
  try {
    const select = $("import-playlist");
    if (select.value === NEW) { // keep the choice, so a second try does not create it again
      const name = $("import-new-playlist").value;
      const id = createPlaylist(name);
      select.prepend(el("option", { value: id }, name));
      select.value = id;
      drawPlaylist();
    }
    const answer = await startIngest(targets, { format, playlistId: select.value, playNext: $("import-next").checked });
    $("import-links").value = "";
    $("import-new-playlist").value = "";
    sheet.close();
    toast(answer.duplicate ? "This download is already running." : "Download started.", { action: "Show", onAction: () => openActivity() });
  } catch (err) {
    showError(err);
  } finally {
    button.disabled = false;
    setText(button.lastElementChild, "Start download");
  }
  return undefined;
}

export function startImporter(actions) {
  ({ openActivity, openSettings } = actions);
  $("import-form").addEventListener("submit", submit);
  $("import-links").addEventListener("input", drawCount);
  $("import-playlist").addEventListener("change", drawPlaylist);
  $("import-paste").hidden = !navigator.clipboard?.readText;
  $("import-paste").addEventListener("click", async () => {
    try {
      addLinks(await navigator.clipboard.readText(), "The clipboard has no link in it.");
    } catch (_) {
      showError(new Error("The browser did not allow pasting. Hold the field and choose Paste."));
    }
  });
  $("import-file-btn").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", async ({ target }) => {
    const [file] = target.files;
    target.value = "";
    if (!file) return;
    addLinks(await file.text(), "No links were found in this file.");
  });
  for (const button of document.querySelectorAll("[data-format]")) {
    button.addEventListener("click", () => {
      ({ format } = button.dataset);
      for (const other of document.querySelectorAll("[data-format]")) other.setAttribute("aria-pressed", other === button);
    });
  }
}

/** Something was shared to Trove from another app. The user still has to press "Start download". */
export async function takeSharedText() {
  if (!new URLSearchParams(location.search).has("shared")) return;
  history.replaceState(history.state, "", location.pathname);
  const cache = await caches.open("trove-shared");
  const text = await (await cache.match("shared"))?.text();
  await cache.delete("shared");
  const links = findLinks(text);
  if (links.length) sheet.open({ text: links.join("\n") });
  else toast("The shared text has no link in it.");
}
