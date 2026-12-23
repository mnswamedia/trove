import { saveSettings, settings } from "../services/settings.js";

export const BANDS = [
  [32, "Sub", "lowshelf"], [64, "Bass", "peaking"], [125, "Low", "peaking"], [250, "Warm", "peaking"],
  [500, "Mid", "peaking"], [1000, "Voice", "peaking"], [4000, "Clear", "peaking"], [16000, "Air", "highshelf"]
];
export const PRESETS = {
  flat: ["Flat", [0, 0, 0, 0, 0, 0, 0, 0]],
  bass: ["Bass Boost", [6, 5.5, 4, 1.5, 0, 0, 0, -1]],
  vocal: ["Vocal", [-3, -2, 0, 1.5, 3.5, 4, 2, 0]],
  rock: ["Rock", [4.5, 3.5, 2, -0.5, -1, 1, 3, 4.5]],
  electronic: ["Electronic", [5.5, 5, 3, 0, 0.5, 2, 3.5, 5]],
  acoustic: ["Acoustic", [2, 2, 1, 0, 1, 2, 3, 3.5]],
  treble: ["Treble", [-2, -1, 0, 0, 1, 2, 4.5, 6.5]],
  custom: ["Custom", null]
};
const ROOMS = {
  studio: { seconds: 0.55, decay: 3.2, dry: 0.88, wet: 0.24 },
  hall: { seconds: 2, decay: 2, dry: 0.76, wet: 0.38 }
};

const FLAT = PRESETS.flat[1];
export const effects = {
  enabled: true, preset: "flat", gains: [...FLAT], customGains: [...FLAT], spatialWidth: 0, roomMode: "off", ...settings.effects
};
if (!Array.isArray(effects.gains) || effects.gains.length !== BANDS.length) effects.gains = [...FLAT];
if (!Array.isArray(effects.customGains) || effects.customGains.length !== BANDS.length) effects.customGains = [...FLAT];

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
  const on = effectsActive();
  if (on) {
    chain ||= buildChain();
    tune();
  }
  const target = on ? chain.input : context.destination;
  for (const source of sources.values()) {
    if (source.target === target) continue;
    source.disconnect();
    source.connect(target);
    source.target = target;
  }
}

const node = (type, options) => new window[type](context, options);
const link = (...nodes) => nodes.reduce((from, to) => from.connect(to));

function buildChain() {
  const bands = BANDS.map(([frequency, , type]) => node("BiquadFilterNode", { type, frequency, Q: type === "peaking" ? 1.4 : 1 }));
  link(...bands);

  // Widener: mix each side with a little of the other, and add a delayed, filtered copy around it.
  const split = node("ChannelSplitterNode", { numberOfOutputs: 2 });
  const merge = node("ChannelMergerNode", { numberOfInputs: 2 });
  bands.at(-1).connect(split);
  const sides = [[0, 1, [380, 1650], 0, 0.011], [1, 0, [820, 3200], 0.00065, 0.017]].map(([side, other, phases, early, late]) => {
    const direct = node("GainNode");
    const cross = node("GainNode");
    split.connect(direct, side).connect(merge, 0, side);
    split.connect(cross, other).connect(merge, 0, side);
    const shelf = node("BiquadFilterNode", { type: "highshelf", frequency: 5500 });
    const wrap = node("GainNode");
    const wrapCross = node("GainNode");
    const shaped = node("BiquadFilterNode", { type: "highpass", frequency: 220 });
    split.connect(shaped, side);
    shaped.connect(shelf);
    const last = node("DelayNode", { delayTime: early });
    link(shelf, ...phases.map((frequency) => node("BiquadFilterNode", { type: "allpass", frequency })), last);
    last.connect(wrap).connect(merge, 0, side);
    link(last, node("DelayNode", { delayTime: late }), wrapCross).connect(merge, 0, other);
    return { direct, cross, wrap, wrapCross, shelf };
  });

  const dry = node("GainNode");
  const wet = node("GainNode");
  const reverb = node("ConvolverNode");
  const limiter = node("DynamicsCompressorNode", { threshold: -1.5, ratio: 12, knee: 3, attack: 0.002, release: 0.1 });
  link(merge, dry, limiter, context.destination);
  link(merge, reverb, wet, limiter);
  return { input: bands[0], bands, sides, dry, wet, reverb, room: null };
}

function tune() {
  const now = context.currentTime;
  const glide = (param, value) => param.setTargetAtTime(value, now, 0.03);
  chain.bands.forEach((band, index) => glide(band.gain, effects.gains[index]));

  const width = effects.spatialWidth > 0 ? (effects.spatialWidth / 100) ** 0.85 : 0;
  const mid = 1 - 0.16 * width;
  const side = 1 + 3.4 * width;
  for (const part of chain.sides) {
    glide(part.direct.gain, (mid + side) / 2);
    glide(part.cross.gain, (mid - side) / 2);
    glide(part.wrap.gain, 0.44 * width);
    glide(part.wrapCross.gain, -0.16 * width);
    glide(part.shelf.gain, 3.5 * width);
  }

  const room = ROOMS[effects.roomMode];
  glide(chain.dry.gain, room?.dry ?? 1);
  glide(chain.wet.gain, room?.wet ?? 0);
  if (room && chain.room !== room) {
    chain.reverb.buffer = impulse(room);
    chain.room = room;
  }
}

function impulse({ seconds, decay }) {
  const length = Math.floor(context.sampleRate * seconds);
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** decay;
  }
  return buffer;
}
