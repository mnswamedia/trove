import { saveSettings, settings } from "../services/settings.js";
import { BANDS, createChain, PRESETS } from "./effects-chain.js";

const FLAT = PRESETS.flat[1];
export const effects = {
  enabled: true, preset: "flat", gains: [...FLAT], customGains: [...FLAT], spatialWidth: 0, roomMode: "off", ...settings.effects
};
if (!Array.isArray(effects.gains) || effects.gains.length !== BANDS.length) effects.gains = [...FLAT];
if (!Array.isArray(effects.customGains) || effects.customGains.length !== BANDS.length) effects.customGains = [...FLAT];
if (PRESETS[effects.preset]?.[1]) effects.gains = [...PRESETS[effects.preset][1]]; // a release can improve a preset

export const effectsActive = () =>
  effects.enabled && (effects.gains.some(Boolean) || effects.spatialWidth > 0 || effects.roomMode !== "off");

let context = null;
let chain = null;
const sources = new Map(); // media element -> source node

/**
 * Sends a media element through the effects. A plain element keeps playing in the background on
 * phones and uses less battery, so an element is only connected once an effect is really on.
 */
export function connect(element) {
  if (!sources.has(element)) {
    if (!effectsActive()) return;
    context ||= new AudioContext({ latencyHint: "playback" });
    sources.set(element, context.createMediaElementSource(element));
  }
  route();
}

export function wakeEffects() {
  if (context?.state === "suspended" || context?.state === "interrupted") context.resume().catch(() => {});
}

export function updateEffects(patch, elements) {
  Object.assign(effects, patch);
  saveSettings({ effects: { ...effects } });
  for (const element of elements) connect(element);
  route();
  wakeEffects();
}

function route() {
  if (!context) return;
  // Once in use, the chain stays while the equalizer is on, so moving a slider through 0 does not click.
  const on = chain ? effects.enabled : effectsActive();
  if (on && !chain) {
    chain = createChain(context);
    chain.output.connect(context.destination);
    chain.set(effects, true);
  } else if (on) chain.set(effects);
  const target = on ? chain.input : context.destination;
  for (const source of sources.values()) {
    if (source.target === target) continue;
    source.disconnect();
    source.connect(target);
    source.target = target;
  }
}
