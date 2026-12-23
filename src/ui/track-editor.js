import { $, el, icon, setText } from "../lib/dom.js";
import { formatBytes, plural, timeAgo } from "../lib/format.js";
import { createSheet } from "../lib/sheet.js";
import { toast } from "../lib/toast.js";
import { coverUrl } from "../services/covers.js";
import { deleteForever, editTracks, library, libraryChanged, moveToTrash, restoreFromTrash, setOwnCover } from "../services/library.js";
import { removeOffline } from "../services/offline.js";
import { confirmAction } from "./confirm.js";

/* ---------------------------------------------------------------- Details */

const FIELDS = ["title", "artist", "album"];
const COVER_SIZE = 600;
let track = null;
let picture; // undefined: unchanged, "": the original, or a new picture as base64

const editor = createSheet($("edit-sheet"));

async function showPicture(src) {
  $("edit-cover").hidden = !src;
  if (src) $("edit-cover").src = src;
}

export function openEditor(item) {
  track = item;
  picture = undefined;
  for (const field of FIELDS) $(`edit-${field}`).value = item[field];
  $("edit-error").hidden = true;
  $("edit-reset").hidden = !item.original;
  $("edit-cover-original").hidden = !item.original || item.cover === item.original.cover;
  showPicture("");
  if (item.cover) coverUrl(item.cover).then((src) => { if (track === item && picture === undefined) showPicture(src); });
  editor.open();
}

/** Makes a chosen picture small enough to store, as a JPEG. */
async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, COVER_SIZE / Math.min(bitmap.width, bitmap.height));
  const side = Math.round(Math.min(bitmap.width, bitmap.height) * scale); // a square from the middle
  const canvas = el("canvas", { width: side, height: side });
  const draw = canvas.getContext("2d");
  draw.fillStyle = "#fff";
  draw.fillRect(0, 0, side, side);
  const [width, height] = [bitmap.width * scale, bitmap.height * scale];
  draw.drawImage(bitmap, (side - width) / 2, (side - height) / 2, width, height);
  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

/** Only what differs from the file is stored, so a later correction there still shows. */
function editOf(item, values) {
  const original = item.original || item;
  return { path: item.path, ...Object.fromEntries(FIELDS.map((field) => [field, values[field] === original[field] ? "" : values[field]])) };
}

async function save(event) {
  event.preventDefault();
  const values = Object.fromEntries(FIELDS.map((field) => [field, $(`edit-${field}`).value.trim()]));
  const button = $("edit-save");
  button.disabled = true;
  $("edit-error").hidden = true;
  try {
    if (FIELDS.some((field) => values[field] !== track[field])) await editTracks([editOf(track, values)]);
    if (picture !== undefined) await setOwnCover(track, picture);
    editor.close();
    toast("Saved.");
  } catch (err) {
    setText($("edit-error"), err.message);
    $("edit-error").hidden = false;
  } finally {
    button.disabled = false;
  }
}

/* -------------------------------------------------- Details of several songs */

const SHARED = ["artist", "album"];
const groupEditor = createSheet($("group-edit-sheet"));
let group = { items: [], before: {} };

/** A field that differs between the songs starts empty, and stays as it is unless something is typed. */
export function openGroupEditor(items, { onDone } = {}) {
  const before = Object.fromEntries(SHARED.map((field) => [field, items.every((item) => item[field] === items[0][field]) ? items[0][field] : ""]));
  group = { items, before, onDone };
  setText($("group-edit-subtitle"), plural(items.length, "song"));
  for (const field of SHARED) {
    $(`group-edit-${field}`).value = before[field];
    $(`group-edit-${field}`).placeholder = items.some((item) => item[field] !== before[field]) ? "Different ones. Leave empty to keep them" : "";
  }
  $("group-edit-error").hidden = true;
  groupEditor.open();
}

async function saveGroup(event) {
  event.preventDefault();
  const { items, before, onDone } = group;
  const changed = SHARED.map((field) => [field, $(`group-edit-${field}`).value.trim()]).filter(([field, value]) => value !== before[field]);
  if (!changed.length) return groupEditor.close();
  const button = $("group-edit-save");
  button.disabled = true;
  try {
    await editTracks(items.map((item) => editOf(item, { ...item, ...Object.fromEntries(changed) })));
    groupEditor.close();
    onDone?.();
    toast(`${plural(items.length, "song")} changed.`, {
      action: "Undo", onAction: () => editTracks(items.map((item) => editOf(item, item))).catch((err) => toast(err.message, { duration: 5000 }))
    });
  } catch (err) {
    setText($("group-edit-error"), err.message);
    $("group-edit-error").hidden = false;
  } finally {
    button.disabled = false;
  }
  return undefined;
}

/* ------------------------------------------------------------------ Trash */

export async function trash(...items) {
  try {
    await moveToTrash(items);
    toast(items.length === 1 ? `"${items[0].title}" is in the trash.` : `${plural(items.length, "song")} moved to the trash.`, { action: "Undo", onAction: () => restore(items) });
    return true;
  } catch (err) {
    toast(err.message, { duration: 5000 });
    return false;
  }
}

export async function restore(items) {
  try {
    await restoreFromTrash(items);
    toast(items.length === 1 ? `"${items[0].title}" is back in your library.` : `${plural(items.length, "song")} restored.`);
  } catch (err) {
    toast(err.message, { duration: 5000 });
  }
}

const bin = createSheet($("trash-sheet"), { onOpen: drawTrash });
export const openTrash = () => bin.open();

async function destroy(items) {
  const what = items.length === 1 ? `"${items[0].title}"` : `All ${plural(items.length, "song")} in the trash`;
  if (!await confirmAction("Delete for good?", `${what} will be deleted from Hugging Face. This cannot be undone.`, "Delete for good")) return;
  try {
    await deleteForever(items);
    await removeOffline(items.map((item) => item.path));
    toast(`${plural(items.length, "song")} deleted.`);
  } catch (err) {
    toast(err.message, { duration: 6000 });
  }
}

function drawTrash() {
  const items = library.trash;
  setText($("trash-subtitle"), items.length ? `${plural(items.length, "song")}, ${formatBytes(items.reduce((sum, item) => sum + item.size, 0))}` : "Empty");
  $("trash-empty").hidden = !items.length;
  $("trash-body").replaceChildren(...(items.length ? items.map((item) => el("div", { class: "flex items-center gap-1 border-b border-line/60 py-2" },
    el("div", { class: "min-w-0 flex-1" }, el("p", { class: "truncate text-sm font-semibold text-heading" }, item.title),
      el("p", { class: "truncate text-xs text-faint" }, [item.artist, `deleted ${timeAgo(item.trashedAt)}`].filter(Boolean).join(" · "))),
    el("button", { type: "button", class: "btn shrink-0", onclick: () => restore([item]) }, icon("undo-2"), "Restore"),
    el("button", { type: "button", class: "btn-icon", title: "Delete for good", "aria-label": `Delete ${item.title} for good`, onclick: () => destroy([item]) }, icon("trash-2"))))
    : [el("p", { class: "hint py-8 text-center" }, "Songs you delete come here first. They stay until you empty the trash.")]));
}

export function startTrackEditor() {
  $("edit-form").addEventListener("submit", save);
  $("group-edit-form").addEventListener("submit", saveGroup);
  $("edit-cover-btn").addEventListener("click", () => $("edit-file").click());
  $("edit-file").addEventListener("change", async ({ target }) => {
    const [file] = target.files;
    target.value = "";
    if (!file) return;
    try {
      picture = await shrink(file);
      showPicture(`data:image/jpeg;base64,${picture}`);
      $("edit-cover-original").hidden = false;
    } catch (_) {
      setText($("edit-error"), "This picture cannot be read.");
      $("edit-error").hidden = false;
    }
  });
  $("edit-cover-original").addEventListener("click", () => {
    const { cover } = track.original || track;
    picture = "";
    $("edit-cover-original").hidden = true;
    showPicture("");
    if (cover) coverUrl(cover).then((src) => { if (picture === "") showPicture(src); });
  });
  $("edit-reset").addEventListener("click", () => {
    for (const field of FIELDS) $(`edit-${field}`).value = track.original[field];
  });
  $("trash-empty").addEventListener("click", () => destroy(library.trash));
  $("trash-btn").addEventListener("click", openTrash);
  libraryChanged.on(() => { if (bin.isOpen) drawTrash(); });
}
