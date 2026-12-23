/**
 * Lets the Back button close the top layer (a sheet, the player, a folder) instead of leaving the app.
 * Each layer is one history entry. History calls are queued because the browser runs them later.
 */
const layers = [];
let queue = Promise.resolve();
let settle = null;

history.replaceState({ depth: 0 }, "");

export function pushLayer(onBack) {
  const layer = { onBack };
  layers.push(layer);
  queue = queue.then(() => {
    if (!layers.includes(layer)) return;
    layer.stored = true;
    history.pushState({ depth: (history.state?.depth || 0) + 1 }, "");
  });
  return layer;
}

/** Removes a layer that was closed another way, together with everything above it. */
export function dropLayer(layer) {
  const index = layers.indexOf(layer);
  if (index < 0) return;
  const removed = layers.splice(index);
  for (const above of removed.slice(1).reverse()) above.onBack();
  queue = queue.then(() => goBack(removed.filter((item) => item.stored).length));
}

function goBack(steps) {
  if (!steps) return null;
  return new Promise((resolve) => {
    const done = () => {
      settle = null;
      resolve();
    };
    settle = done;
    setTimeout(() => { if (settle === done) done(); }, 500); // in case the browser swallows the event
    history.go(-steps);
  });
}

addEventListener("popstate", () => {
  if (settle) return settle();
  const depth = history.state?.depth || 0;
  while (layers.length > depth) layers.pop().onBack();
  if (depth > layers.length) queue = queue.then(() => goBack(depth - layers.length)); // the Forward button
});
