import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { PRESETS as ALL } from "../../src/player/effects-chain.js";

const PRESETS = Object.fromEntries(Object.entries(ALL).filter(([, preset]) => preset[1]).map(([id, preset]) => [id, preset[1]]));

/** Runs a loud test tone through the real effects chain and measures what comes out. */
async function measure(page, cases) {
  const source = (await readFile("src/player/effects-chain.js", "utf8")).replace(/^export /gm, "");
  await page.goto("about:blank");
  return page.evaluate(`(async () => {
    ${source}
    const rate = 48000;
    const results = [];
    for (const { settings, tones, loud } of ${JSON.stringify(cases)}) {
      const context = new OfflineAudioContext(2, rate * 2, rate);
      const input = context.createBuffer(2, rate * 2, rate);
      for (let channel = 0; channel < 2; channel += 1) {
        const data = input.getChannelData(channel);
        for (let i = 0; i < data.length; i += 1) {
          for (const tone of tones) data[i] += (loud / tones.length) * Math.sin((2 * Math.PI * tone * i) / rate + channel * tone);
        }
      }
      const chain = createChain(context);
      chain.set(settings, true);
      const player = new AudioBufferSourceNode(context, { buffer: input });
      player.connect(chain.input);
      chain.output.connect(context.destination);
      player.start();
      const output = (await context.startRendering()).getChannelData(0).subarray(rate);
      const peak = output.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
      // Take the test tones out of the result. What is left was added by the chain.
      let left = Float64Array.from(output);
      let level = 0;
      for (const tone of tones) {
        let sin = 0;
        let cos = 0;
        output.forEach((value, i) => { sin += value * Math.sin((2 * Math.PI * tone * i) / rate); cos += value * Math.cos((2 * Math.PI * tone * i) / rate); });
        sin *= 2 / rate;
        cos *= 2 / rate;
        level = Math.hypot(sin, cos);
        left = left.map((value, i) => value - sin * Math.sin((2 * Math.PI * tone * i) / rate) - cos * Math.cos((2 * Math.PI * tone * i) / rate));
      }
      const power = (list) => list.reduce((sum, value) => sum + value * value, 0);
      results.push({ peak, level, noiseDb: 10 * Math.log10(power(left) / power(output)) });
    }
    return results;
  })()`);
}

const plain = { spatialWidth: 0, roomMode: "off" };

test("the equalizer adds no noise or distortion, even to the loudest songs", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the same everywhere");
  const presets = [...Object.values(PRESETS), Array(8).fill(12)];
  const cases = presets.flatMap((gains) => [[60], [64, 440, 1000, 5000], [12000]].map((tones) => ({ settings: { ...plain, gains }, tones, loud: 1 })));
  for (const [index, { peak, noiseDb }] of (await measure(page, cases)).entries()) {
    const name = JSON.stringify([cases[index].settings.gains, cases[index].tones]);
    expect(peak, name).toBeLessThanOrEqual(1);
    expect(noiseDb, name).toBeLessThan(-60);
  }
});

test("a flat equalizer only lowers the level by 1 dB, and width and rooms never go past full scale", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the same everywhere");
  const flat = Array(8).fill(0);
  const wide = ["off", "studio", "hall"].map((roomMode) => ({ settings: { gains: PRESETS.bass, spatialWidth: 100, roomMode }, tones: [60, 440, 3000], loud: 1 }));
  const [quiet, ...rest] = await measure(page, [{ settings: { ...plain, gains: flat }, tones: [1000], loud: 0.5 }, ...wide]);
  expect(quiet.level).toBeCloseTo(0.5 * 10 ** (-1 / 20), 2);
  for (const { peak } of rest) expect(peak).toBeLessThanOrEqual(1.02);
});
