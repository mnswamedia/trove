import { buzz } from "./dom.js";
import { moveTo } from "./motion.js";

const SWIPE = 75;
const LONG_PRESS = 450;
const canHandle = (event) => event.isPrimary && event.pointerType !== "mouse";

/**
 * Rows: swipe right, swipe left and long press. Vertical scrolling stays with the browser. `onMenu` is for
 * a right click, and is the same as a long press unless it is given.
 */
export function rowGestures(container, { onRight, onLeft, onLongPress, onMenu = onLongPress, canSwipe = () => true }) {
  let row = null;
  let startX = 0;
  let startY = 0;
  let offset = 0;
  let timer = 0;
  let blockClick = false;

  const stop = () => {
    clearTimeout(timer);
    row = null;
  };

  container.addEventListener("pointerdown", (event) => {
    blockClick = false;
    if (!canHandle(event)) return;
    row = event.target.closest(".row");
    if (!row?.item?.path || row.item.isFolder) return stop();
    startX = event.clientX;
    startY = event.clientY;
    offset = 0;
    timer = setTimeout(() => {
      const { item } = row;
      stop();
      blockClick = true;
      buzz(15);
      onLongPress(item);
    }, LONG_PRESS);
  });
  container.addEventListener("pointermove", (event) => {
    if (!row || !event.isPrimary) return;
    const dx = event.clientX - startX;
    if (Math.abs(dx) > 8 || Math.abs(event.clientY - startY) > 8) clearTimeout(timer);
    if (!offset && (Math.abs(dx) < 12 || !canSwipe())) return;
    if (!offset) row.setPointerCapture(event.pointerId);
    const wasPast = Math.abs(offset) >= SWIPE;
    offset = dx;
    if (!wasPast && Math.abs(offset) >= SWIPE) buzz();
    row.firstElementChild.style.transform = `translateX(${Math.max(-110, Math.min(110, dx))}px)`;
  });
  const end = (event) => {
    if (!row) return;
    const { item, firstElementChild: content } = row;
    const moved = offset;
    stop();
    if (!moved) return;
    blockClick = true;
    moveTo(content, "none");
    if (event.type === "pointercancel") return;
    if (moved >= SWIPE) onRight(item);
    else if (moved <= -SWIPE) onLeft(item);
  };
  container.addEventListener("pointerup", end);
  container.addEventListener("pointercancel", end);
  container.addEventListener("click", (event) => {
    if (!blockClick) return;
    blockClick = false;
    event.stopPropagation();
    event.preventDefault();
  }, true);
  container.addEventListener("contextmenu", (event) => {
    const item = event.target.closest(".row")?.item;
    if (!item || item.isFolder) return;
    event.preventDefault();
    if (!blockClick && !row) onMenu(item); // a finger that is still down is a long press
  });
}

/**
 * One swipe in any of the given directions. `follow` moves an element along with the finger. A swipe
 * never ends in a click, so elements can use normal click handlers next to this.
 */
export function swipe(node, { left, right, up, down, doubleTap, follow, threshold = 60 }) {
  let start = null;
  let lastTap = 0;
  let swipedAt = -Infinity;
  node.style.touchAction = "none";
  node.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.target.closest("input, [data-no-swipe]")) return;
    start = { x: event.clientX, y: event.clientY, axis: null };
  });
  node.addEventListener("pointermove", (event) => {
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.axis) {
      if (Math.hypot(dx, dy) < 16) return;
      start.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      node.setPointerCapture(event.pointerId);
    }
    if (follow && start.axis === "x") follow.style.transform = `translateX(${dx * 0.6}px)`;
  });
  const end = (event) => {
    if (!start) return;
    const { axis, x, y } = start;
    const dx = event.clientX - x;
    const dy = event.clientY - y;
    start = null;
    if (axis) swipedAt = event.timeStamp;
    if (follow && axis === "x") moveTo(follow, "none");
    if (event.type === "pointercancel") return;
    if (axis === "x" && dx <= -threshold) left?.();
    else if (axis === "x" && dx >= threshold) right?.();
    else if (axis === "y" && dy <= -threshold) up?.();
    else if (axis === "y" && dy >= threshold) down?.();
    else if (!axis && doubleTap) onTap(event);
  };
  const onTap = (event) => {
    const isDouble = event.timeStamp - lastTap < 300;
    lastTap = isDouble ? 0 : event.timeStamp;
    if (isDouble) doubleTap(event);
  };
  node.addEventListener("click", (event) => {
    if (event.timeStamp - swipedAt > 300) return;
    event.stopPropagation();
    event.preventDefault();
  }, true);
  node.addEventListener("pointerup", end);
  node.addEventListener("pointercancel", end);
}

/** Pull down at the top of a list to refresh it. */
export function pullToRefresh(scroller, indicator, onRefresh) {
  const THRESHOLD = 65;
  let startY = null;
  let distance = 0;
  const show = (amount) => {
    indicator.style.opacity = Math.min(1, amount / THRESHOLD);
    indicator.style.transform = `translate(-50%, ${Math.min(amount, 90) * 0.6 - 40}px)`;
    indicator.lastElementChild.textContent = amount >= THRESHOLD ? "Release to refresh" : "Pull to refresh";
  };
  scroller.addEventListener("touchstart", (event) => {
    startY = scroller.scrollTop <= 0 && event.touches.length === 1 ? event.touches[0].clientY : null;
    distance = 0;
  }, { passive: true });
  scroller.addEventListener("touchmove", (event) => {
    if (startY === null) return;
    const next = scroller.scrollTop > 0 ? 0 : Math.max(0, (event.touches[0].clientY - startY) * 0.5);
    if (distance < THRESHOLD && next >= THRESHOLD) buzz();
    if (next !== distance) show(distance = next);
  }, { passive: true });
  const end = async () => {
    if (startY === null) return;
    startY = null;
    if (distance >= THRESHOLD) {
      indicator.lastElementChild.textContent = "Updating…";
      indicator.firstElementChild.classList.add("animate-spin");
      await onRefresh();
      indicator.firstElementChild.classList.remove("animate-spin");
    }
    if (distance && startY === null) show(0);
  };
  scroller.addEventListener("touchend", end);
  scroller.addEventListener("touchcancel", end);
}
