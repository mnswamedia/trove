import { $, setText } from "../lib/dom.js";
import { createSheet } from "../lib/sheet.js";

let resolve = null;
const settle = (answer) => {
  resolve?.(answer);
  resolve = null;
};
const sheet = createSheet($("confirm-sheet"), { onClose: () => settle(false) });

$("confirm-ok").addEventListener("click", () => {
  settle(true);
  sheet.close();
});

/** Asks before something that cannot be undone. `ok` names the action, for example "Delete". */
export function confirmAction(title, text, ok) {
  setText($("confirm-title"), title);
  setText($("confirm-text"), text);
  setText($("confirm-ok"), ok);
  sheet.open();
  return new Promise((done) => { resolve = done; });
}
