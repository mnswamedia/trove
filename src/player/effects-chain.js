/**
 * The sound effects as one Web Audio graph. Nothing is imported here, so the tests can measure it.
 *
 *   level -> bands -> width -> dry + room -> limiter -> trim
 *
 * Boosting a band can push a loud song past full scale, which sounds like crackling. So the level is
 * first lowered by as much as the bands raise their loudest point. The limiter only catches the rest.
 */
export const BANDS = [
  [32, "Sub", "lowshelf"], [64, "Bass", "peaking"], [125, "Low", "peaking"], [250, "Warm", "peaking"],
  [500, "Mid", "peaking"], [1000, "Voice", "peaking"], [4000, "Clear", "peaking"], [16000, "Air", "highshelf"]
];
export const PRESETS = {
  flat: ["Flat", [0, 0, 0, 0, 0, 0, 0, 0]],
  bass: ["Bass Boost", [4, 4, 3, 1, 0, 0, 0, 0]],
  vocal: ["Vocal", [-3, -2, -1, 0, 2, 3, 2, 0]],
  rock: ["Rock", [3, 3, 1.5, -0.5, -1, 0.5, 2.5, 3]],
  electronic: ["Electronic", [4, 3.5, 2, 0, -0.5, 1, 2, 3.5]],
  acoustic: ["Acoustic", [1.5, 1.5, 1, 0, 0.5, 1, 2, 2.5]],
  treble: ["Treble", [-1, -1, 0, 0, 0, 1, 3, 4.5]],
  custom: ["Custom", null]
};
const WIDTHS = [0, 1.4, 1.4, 1.4, 1.4, 1, 0.7, 0]; // Q. The upper bands are further apart, so they are wider.
export const ROOMS = {
  studio: { seconds: 0.5, delay: 0.008, tone: 6000, dry: 0.93, wet: 0.2 },
  hall: { seconds: 1.9, delay: 0.022, tone: 4200, dry: 0.87, wet: 0.3 }
};

const GLIDE = 0.04; // seconds, so that changes do not click
const HEADROOM = 1; // dB
const LIMIT = { threshold: -1, knee: 0, ratio: 20, attack: 0.003, release: 0.25 };
const fromDb = (db) => 10 ** (db / 20);

/** How much one band changes a frequency, in dB. The formulas are the ones browsers use for these filters. */
function bandDb(index, gain, frequency, rate) {
  if (!gain) return 0;
  const [center, , type] = BANDS[index];
  const a = 10 ** (gain / 40);
  const w0 = (2 * Math.PI * Math.min(center, rate / 2)) / rate;
  const cos = Math.cos(w0);
  let b;
  let d;
  if (type === "peaking") {
    const alpha = Math.sin(w0) / (2 * WIDTHS[index]);
    b = [1 + alpha * a, -2 * cos, 1 - alpha * a];
    d = [1 + alpha / a, -2 * cos, 1 - alpha / a];
  } else {
    const s = type === "lowshelf" ? 1 : -1;
    const k = Math.sin(w0) * Math.SQRT2 * Math.sqrt(a);
    b = [a * (a + 1 - s * (a - 1) * cos + k), 2 * s * a * (a - 1 - s * (a + 1) * cos), a * (a + 1 - s * (a - 1) * cos - k)];
    d = [a + 1 + s * (a - 1) * cos + k, -2 * s * (a - 1 + s * (a + 1) * cos), a + 1 + s * (a - 1) * cos - k];
  }
  const w = (2 * Math.PI * frequency) / rate;
  const power = ([x, y, z]) => (x + y * Math.cos(w) + z * Math.cos(2 * w)) ** 2 + (y * Math.sin(w) + z * Math.sin(2 * w)) ** 2;
  return 10 * Math.log10(power(b) / power(d));
}

/** The loudest point of all bands together, in dB. Never below 0. */
export function peakBoost(gains, rate = 48000) {
  let peak = 0;
  for (let frequency = 20; frequency < Math.min(20000, rate / 2); frequency *= 1.06) {
    peak = Math.max(peak, gains.reduce((sum, gain, index) => sum + bandDb(index, gain, frequency, rate), 0));
  }
  return peak;
}

/**
 * The echo of a room: noise that fades evenly and gets darker, like in a real room, with nothing
 * below 200 Hz. Both ears get their own, and the total energy is 1, so `wet` is the true level.
 */
function echo(context, { seconds, delay, tone }) {
  const rate = context.sampleRate;
  const start = Math.floor(delay * rate);
  const length = start + Math.floor(seconds * rate);
  const buffer = context.createBuffer(2, length, rate);
  const lowCut = 1 - Math.exp((-2 * Math.PI * 200) / rate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    let first = 0;
    let second = 0;
    let low = 0;
    let energy = 0;
    for (let i = start; i < length; i += 1) {
      const time = (i - start) / rate;
      const part = time / seconds;
      const smooth = 1 - Math.exp((-2 * Math.PI * tone * (1 - 0.65 * part)) / rate);
      first += smooth * (Math.random() * 2 - 1 - first);
      second += smooth * (first - second);
      low += lowCut * (second - low);
      data[i] = (second - low) * 10 ** (-3 * part) * Math.min(1, time / 0.006) * Math.min(1, (1 - part) * 10);
      energy += data[i] ** 2;
    }
    const scale = 1 / Math.sqrt(energy);
    for (let i = start; i < length; i += 1) data[i] *= scale;
  }
  return buffer;
}

export function createChain(context) {
  const gain = (value = 1) => new GainNode(context, { gain: value });
  const link = (...nodes) => nodes.reduce((from, to) => from.connect(to));

  const level = new GainNode(context, { channelCount: 2, channelCountMode: "explicit" }); // mono songs become stereo here
  const bands = BANDS.map(([frequency, , type], index) => {
    const band = new BiquadFilterNode(context, { type, frequency: Math.min(frequency, context.sampleRate / 2), Q: WIDTHS[index] || 1 });
    for (const param of [band.gain, band.frequency, band.Q, band.detune]) param.automationRate = "k-rate"; // much less work for a phone
    return band;
  });
  const mix = gain();
  link(level, ...bands, mix);

  // Width: add more of what differs between left and right. The bass stays in the middle.
  const split = new ChannelSplitterNode(context, { numberOfOutputs: 2 });
  const merge = new ChannelMergerNode(context, { numberOfInputs: 2 });
  const side = new BiquadFilterNode(context, { type: "highpass", frequency: 160, Q: -3, channelCount: 1, channelCountMode: "explicit" });
  const width = gain(0);
  bands.at(-1).connect(split);
  split.connect(gain(0.5), 0).connect(side);
  split.connect(gain(-0.5), 1).connect(side);
  link(side, width);
  width.connect(merge, 0, 0);
  width.connect(gain(-1)).connect(merge, 0, 1);
  merge.connect(mix);

  const dry = gain();
  const limiter = new DynamicsCompressorNode(context, LIMIT);
  // Browsers make a compressor's output louder by this much, which would undo the limit.
  const trim = gain(fromDb(LIMIT.threshold * (1 - 1 / LIMIT.ratio) * 0.6));
  link(mix, dry, limiter, trim);

  let room = null;

  function setRoom(name, glide) {
    if ((room?.name || "off") === name) return;
    if (room) {
      const { convolver, wet } = room;
      glide(wet.gain, 0);
      setTimeout(() => { mix.disconnect(convolver); wet.disconnect(); }, 500);
      room = null;
    }
    const type = ROOMS[name];
    if (!type) return;
    const convolver = new ConvolverNode(context, { disableNormalization: true, buffer: echo(context, type) });
    const wet = gain(0);
    link(mix, convolver, wet, limiter);
    glide(wet.gain, type.wet);
    room = { name, convolver, wet };
  }

  /** `atOnce` is for the first time, before any sound has passed. */
  function set({ gains, spatialWidth, roomMode }, atOnce = false) {
    const glide = (param, value) => (atOnce ? param.setValueAtTime(value, context.currentTime) : param.setTargetAtTime(value, context.currentTime, GLIDE));
    const wider = 1.2 * (spatialWidth / 100);
    bands.forEach((band, index) => glide(band.gain, gains[index]));
    glide(level.gain, fromDb(-peakBoost(gains, context.sampleRate) - HEADROOM) / (1 + 0.4 * wider));
    glide(width.gain, wider);
    glide(dry.gain, ROOMS[roomMode]?.dry ?? 1);
    setRoom(ROOMS[roomMode] ? roomMode : "off", glide);
  }

  return { input: level, output: trim, set };
}
