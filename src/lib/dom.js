export const $ = (id) => document.getElementById(id);

const SVG = "http://www.w3.org/2000/svg";

/** An icon from the sprite. Build-time tooling finds the names by scanning the source. */
export function icon(name, className = "w-4 h-4") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", `icon ${className}`);
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(SVG, "use"));
  return setIcon(svg, name);
}

export function setIcon(svg, name) {
  const href = `#i-${name}`;
  const use = svg.firstElementChild;
  if (use.getAttribute("href") !== href) use.setAttribute("href", href);
  return svg;
}

/**
 * Creates an element. Strings become text nodes, never HTML, so names from files, YouTube or AI
 * cannot inject markup.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== "string") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child != null && child !== false));
  return node;
}

export function setText(node, text) {
  const value = String(text ?? "");
  if (node.textContent !== value) node.textContent = value;
}

/** For toggles: sets the pressed state and the label that says what a press will do. */
export function setPressed(button, pressed, label) {
  button.setAttribute("aria-pressed", String(Boolean(pressed)));
  if (label) {
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}

export function setSlider(input, value) {
  input.value = value;
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  input.style.setProperty("--fill", `${max > min ? ((input.value - min) / (max - min)) * 100 : 0}%`);
}

/** Opens a popover menu next to its button. The browser handles Escape and outside taps. */
export function attachMenu(button, menu, { align = "end", side = "bottom" } = {}) {
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", "false");
  button.popoverTargetElement = menu;
  menu.addEventListener("toggle", (event) => {
    const open = event.newState === "open";
    button.setAttribute("aria-expanded", String(open));
    if (!open) return;
    const anchor = button.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = menu;
    const left = align === "end" ? anchor.right - width : anchor.left;
    const top = side === "top" ? anchor.top - height - 8 : anchor.bottom + 6;
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`;
  });
  menu.addEventListener("click", (event) => {
    if (event.target.closest(".menu-item")) menu.hidePopover();
  });
}

export const buzz = (ms = 8) => navigator.vibrate?.(ms);
