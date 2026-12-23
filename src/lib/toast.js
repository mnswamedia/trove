import { $, el } from "./dom.js";
import { topLayer, topLayerChanged } from "./sheet.js";

let timer = 0;

/** A short message. With `action` it also gets a button, for example "Undo". */
export function toast(message, { action, onAction, duration = action ? 8000 : 3000 } = {}) {
  const node = $("toast");
  node.replaceChildren(el("span", {}, message));
  if (action) {
    node.append(el("button", {
      type: "button",
      class: "shrink-0 rounded-full bg-on-primary/15 px-3 py-1 font-bold",
      onclick: () => { hide(); onAction(); }
    }, action));
  }
  hide();
  show();
  timer = setTimeout(hide, duration);
}

function show() {
  const node = $("toast");
  topLayer().append(node);
  node.showPopover();
}

function hide() {
  clearTimeout(timer);
  const node = $("toast");
  if (node.matches(":popover-open")) node.hidePopover();
}

topLayerChanged.on(() => {
  if ($("toast").matches(":popover-open")) show();
});
