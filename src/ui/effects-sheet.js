import { $, el, setPressed, setSlider, setText } from "../lib/dom.js";
import { createSheet } from "../lib/sheet.js";
import { effects, updateEffects } from "../player/effects.js";
import { BANDS, PRESETS } from "../player/effects-chain.js";
import { mediaElements } from "../player/player.js";

const sheet = createSheet($("effects-sheet"));
const sliders = [];
const values = [];

const change = (patch) => {
  updateEffects(patch, mediaElements());
  draw();
};

function draw() {
  setPressed($("effects-power"), effects.enabled, effects.enabled ? "Turn the equalizer off" : "Turn the equalizer on");
  setText($("effects-power"), effects.enabled ? "On" : "Off");
  for (const button of $("effects-presets").children) button.setAttribute("aria-pressed", button.dataset.preset === effects.preset);
  for (const button of document.querySelectorAll("[data-room]")) button.setAttribute("aria-pressed", button.dataset.room === effects.roomMode);
  effects.gains.forEach((gain, index) => {
    sliders[index].value = gain;
    setText(values[index], gain > 0 ? `+${gain}` : gain);
  });
  setSlider($("effects-width"), effects.spatialWidth);
  setText($("effects-width-label"), `${effects.spatialWidth}%`);
  setText($("effects-label"), effects.enabled && effects.preset !== "flat" ? PRESETS[effects.preset]?.[0].split(" ")[0] : "EQ");
}

export function startEffects() {
  $("effects-btn").addEventListener("click", () => sheet.open());
  $("effects-power").addEventListener("click", () => change({ enabled: !effects.enabled }));
  $("effects-presets").append(...Object.entries(PRESETS).map(([id, [name, gains]]) =>
    el("button", {
      type: "button", class: "btn-tool shrink-0 rounded-xl", "data-preset": id,
      onclick: () => change({ enabled: true, preset: id, gains: [...(gains || effects.customGains)] })
    }, name)));
  BANDS.forEach(([frequency, name], index) => {
    const label = frequency < 1000 ? String(frequency) : `${frequency / 1000}k`;
    sliders[index] = el("input", {
      type: "range", min: "-12", max: "12", step: "0.5", class: "slider-vertical h-40", "aria-label": `${name}, ${label} hertz`,
      oninput(event) {
        const gains = [...effects.gains];
        gains[index] = Number(event.target.value);
        change({ enabled: true, preset: "custom", gains, customGains: gains });
      }
    });
    values[index] = el("span", { class: "font-mono text-[11px] font-bold text-heading" });
    $("effects-bands").append(el("div", { class: "flex min-w-0 flex-1 flex-col items-center gap-2" }, values[index], sliders[index],
      el("span", { class: "font-mono text-xs font-bold text-heading" }, label), el("span", { class: "text-[10px] text-faint" }, name)));
  });
  $("effects-width").addEventListener("input", ({ target }) => change({ enabled: true, spatialWidth: Number(target.value) }));
  for (const button of document.querySelectorAll("[data-room]")) button.addEventListener("click", () => change({ enabled: true, roomMode: button.dataset.room }));
  draw();
}
