import { closeTopLayer, dropLayer, pushLayer } from "./back-stack.js";
import { emitter } from "./emitter.js";
import { moveTo } from "./motion.js";

const open = [];
/** The page behind a modal dialog cannot be used, so messages are placed inside the top one. */
export const topLayer = () => open.at(-1) || document.body;
export const topLayerChanged = emitter();

const sheets = new Map(); // dialog -> sheet
export const closeAllSheets = () => { for (const dialog of [...open].reverse()) sheets.get(dialog).close(); };

/**
 * iPhones slide the keyboard over the page. Sheets move up by its height, so their fields stay visible.
 * The page can stay shifted when the keyboard is gone, so it is put back.
 */
visualViewport?.addEventListener("resize", () => {
  const covered = Math.round(innerHeight - visualViewport.height * visualViewport.scale);
  document.documentElement.style.setProperty("--keyboard", `${covered > 120 ? covered : 0}px`);
  if (covered <= 120 && visualViewport.scale === 1) scrollTo(0, 0);
});

const HIDDEN = { bottom: "translateY(105%)", top: "translateY(-105%)" };

/**
 * A panel that slides in. It is a native <dialog>, so the browser keeps focus inside, returns focus
 * afterwards and hides the page behind it from screen readers. Back, Escape, a tap outside and a
 * swipe on the header all close it. Back and Escape first leave a view that was opened inside it.
 */
export function createSheet(dialog, { from = "bottom", onOpen, onClose, handle = dialog.querySelector(".sheet-head") } = {}) {
  let layer = null;
  const hidden = HIDDEN[from];

  async function hide() {
    layer = null;
    open.splice(open.indexOf(dialog), 1);
    topLayerChanged.emit();
    dialog.dataset.closing = "";
    onClose?.();
    if (await moveTo(dialog, hidden, { leave: true })) {
      dialog.close();
      delete dialog.dataset.closing;
    }
  }

  const sheet = {
    get isOpen() { return Boolean(layer); },
    open(...args) {
      if (!layer) {
        layer = pushLayer(hide);
        delete dialog.dataset.closing;
        const start = dialog.open ? undefined : hidden;
        if (!dialog.open) dialog.showModal();
        moveTo(dialog, "none", { from: start });
        open.push(dialog);
        topLayerChanged.emit();
      }
      onOpen?.(...args);
    },
    close() {
      if (!layer) return;
      const mine = layer;
      hide();
      dropLayer(mine, { above: true });
    }
  };

  sheets.set(dialog, sheet);
  dialog.addEventListener("cancel", (event) => {
    if (event.target !== dialog) return;
    event.preventDefault();
    closeTopLayer(); // Chrome on Android sends this for the Back button
  });
  dialog.addEventListener("close", () => { if (layer) sheet.close(); }); // the browser closed it anyway
  const isOutside = (event) => {
    if (event.target !== dialog) return false;
    const box = dialog.getBoundingClientRect();
    return event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right;
  };
  let pressedOutside = false; // the press has to start there too, or the tap that opened the sheet could close it
  dialog.addEventListener("pointerdown", (event) => { pressedOutside = isOutside(event); });
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) return sheet.close();
    if (pressedOutside && isOutside(event)) sheet.close();
  });
  if (handle) dragToClose(dialog, handle, from === "top" ? -1 : 1, sheet);
  return sheet;
}

function dragToClose(dialog, handle, direction, sheet) {
  let startY = null;
  let offset = 0;
  let last = null; // the previous point, to tell a quick flick from a slow drag
  let speed = 0;
  handle.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button, input, a, select")) return;
    startY = event.clientY;
    offset = 0;
    speed = 0;
    last = event;
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener("pointermove", (event) => {
    if (startY === null) return;
    offset = Math.max(0, (event.clientY - startY) * direction);
    speed = ((event.clientY - last.clientY) * direction) / Math.max(1, event.timeStamp - last.timeStamp);
    last = event;
    dialog.style.transform = `translateY(${offset * direction}px)`;
  });
  const end = () => {
    if (startY === null) return;
    startY = null;
    if (offset > 80 || (offset > 15 && speed > 0.5)) sheet.close();
    else if (offset) moveTo(dialog, "none");
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
