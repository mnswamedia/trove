/** All movement in the app uses these two settings. */
const ENTER = { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
const LEAVE = { duration: 180, easing: "cubic-bezier(0.4, 0, 1, 1)" };
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const running = new WeakMap();

/**
 * Moves an element to a transform, starting from wherever it is now, so an animation can be
 * reversed halfway. Resolves to false when another move took over.
 */
export async function moveTo(node, transform, { from, leave = false } = {}) {
  const start = from ?? getComputedStyle(node).transform;
  running.get(node)?.cancel();
  node.style.transform = transform;
  const timing = leave ? LEAVE : ENTER;
  const animation = node.animate([{ transform: start }, { transform }], reduced.matches ? { duration: 1 } : timing);
  running.set(node, animation);
  try {
    await animation.finished;
    return true;
  } catch (_) {
    return false;
  }
}
