/**
 * What the Back button does. Everything that can be closed or left is a layer: a panel, an opened
 * playlist inside it, the player, a folder, a search. Back undoes the newest one. On touch devices the last
 * Back shows a warning first, so the app is not closed by accident.
 *
 * The browser history has one entry for each layer. All changes made by one tap are compared with it once,
 * so closing a panel and opening a page in one tap leaves the history as it is. Chrome's Back button skips
 * entries that were added without a tap since the last Back, so new ones wait for the next tap.
 */
const layers = [];
let depth = history.state?.depth || 0; // where the browser is. Not 0 after a reload
let warn = null; // shows the warning before the app closes
let guarded = false; // one more entry at the bottom, which Back uses up for the warning
let tapped = false; // since the last Back
let busy = false;
let arrived = null; // set while going back from here, not by the user

const wanted = () => layers.length + Number(guarded);

function sync() {
  if (busy) return;
  busy = true;
  setTimeout(async () => {
    while (depth > wanted()) await goBack(depth - wanted());
    while (depth < wanted() && tapped) history.pushState({ depth: depth += 1 }, "");
    busy = false;
    if (depth > wanted()) sync();
  });
}

function goBack(steps) {
  return new Promise((resolve) => {
    const done = () => {
      if (arrived !== done) return;
      arrived = null;
      tapped = false;
      depth = Math.min(history.state?.depth || 0, depth - steps);
      resolve();
    };
    arrived = done;
    setTimeout(done, 500); // in case the browser swallows the event
    history.go(-steps);
  });
}

export function pushLayer(onBack) {
  const layer = { onBack };
  layers.push(layer);
  sync();
  return layer;
}

/** Removes a layer that was closed another way. `above` also closes everything that was opened from it. */
export function dropLayer(layer, { above = false } = {}) {
  const index = layers.indexOf(layer);
  if (index < 0) return;
  const removed = layers.splice(index, above ? Infinity : 1);
  for (const child of removed.slice(1).reverse()) child.onBack();
  sync();
}

/** The same as the Back button, for Escape. */
export function closeTopLayer() {
  layers.pop()?.onBack();
  sync();
}

/** A view inside another one, like an opened playlist in a panel. `leave` runs however it is left. */
export function createStep(leave) {
  let layer = null;
  const left = () => {
    layer = null;
    leave();
  };
  return {
    open() { layer ||= pushLayer(left); },
    close() {
      if (!layer) return;
      const mine = layer;
      left();
      dropLayer(mine);
    }
  };
}

addEventListener("popstate", () => {
  if (arrived) return arrived();
  const now = history.state?.depth || 0;
  const steps = depth - now; // negative for the Forward button, which has nothing to open again
  depth = now;
  tapped = false;
  const menu = document.querySelector("[popover]:popover-open:not(#toast)"); // Chrome closes menus itself, other browsers do not
  if (steps > 0 && menu) menu.hidePopover();
  else for (let i = 0; i < steps; i += 1) {
    if (layers.length) layers.pop().onBack();
    else if (guarded) {
      guarded = false;
      warn();
    }
  }
  return sync();
});

for (const type of ["pointerup", "click", "keydown"]) {
  addEventListener(type, () => {
    tapped = true;
    guarded = Boolean(warn);
    if (depth !== wanted()) sync();
  }, true);
}

/** Turns the warning on where Back closes the app. iPhones and computers have no such button. */
export function warnBeforeClosing(showWarning) {
  if (matchMedia("(pointer: coarse)").matches && !("standalone" in navigator)) {
    warn = showWarning;
    guarded = depth > 0; // still there after a reload
  }
  sync();
}
