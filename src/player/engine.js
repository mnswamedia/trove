import { emitter } from "../lib/emitter.js";
import { settings } from "../services/settings.js";
import { connect, wakeEffects } from "./effects.js";

const TARGET_LUFS = -14;

/**
 * Plays sound. Two audio elements take turns, so one song can fade out while the next fades in.
 * Videos use the <video> element on the page. Which song to play is decided in player.js.
 */
export class Engine {
  constructor(video) {
    this.decks = [this.createDeck(new Audio()), this.createDeck(new Audio())];
    this.videoDeck = this.createDeck(video);
    this.active = this.decks[0];
    this.rate = 1;
    this.master = 1; // the sleep timer fades this
    this.fade = null;
    this.events = emitter(); // (name, element)
  }

  createDeck(element) {
    const deck = { element, url: "", level: 1, loudness: 1 };
    element.preload = "auto";
    element.crossOrigin = "anonymous";
    for (const name of ["play", "playing", "pause", "waiting", "timeupdate", "durationchange", "ended", "error"]) {
      element.addEventListener(name, () => {
        if (deck === this.active && deck.url) this.events.emit(name, element);
      });
    }
    return deck;
  }

  get element() { return this.active.element; }
  get elements() { return [...this.decks, this.videoDeck].map((deck) => deck.element); }
  get paused() { return this.element.paused; }
  get time() { return this.element.currentTime || 0; }
  get duration() { return Number.isFinite(this.element.duration) ? this.element.duration : 0; }

  /** Loads an address and optionally plays it, fading over from the current song for `fade` seconds. */
  async load(url, options = {}) {
    const { video = false, lufs = null, startAt = 0, play = true, fade = 0 } = options;
    this.finishFade();
    const old = this.active;
    const overlap = fade > 0 && play && !video && old !== this.videoDeck && !old.element.paused;
    const next = video ? this.videoDeck : overlap || old === this.videoDeck ? this.decks.find((deck) => deck !== old) : old;
    if (!overlap && old !== next) this.empty(old);
    this.active = next;
    this.release(next);
    next.url = url;
    next.loudness = settings.normalize && lufs !== null ? Math.min(1, 10 ** ((TARGET_LUFS - lufs) / 20)) : 1;
    next.level = overlap ? 0 : 1;
    const { element } = next;
    element.src = url;
    element.defaultPlaybackRate = this.rate;
    element.playbackRate = this.rate;
    element.preservesPitch = true;
    if (startAt > 0) element.currentTime = startAt;
    this.applyVolume();
    if (!play) return;
    connect(element);
    wakeEffects();
    try {
      await element.play();
    } catch (err) {
      if (overlap && this.active === next && err.name === "NotAllowedError") {
        next.url = ""; // this phone lets only the first element play, so go on without overlapping
        this.active = old;
        await this.load(url, { ...options, fade: 0 });
        return;
      }
      if (overlap) this.empty(old);
      throw err;
    }
    if (overlap && this.active === next) this.startFade(old, next, fade);
    else if (overlap) this.empty(old);
  }

  startFade(from, to, seconds) {
    const start = performance.now();
    const step = () => {
      const progress = Math.min(1, (performance.now() - start) / (seconds * 1000));
      to.level = Math.sin((progress * Math.PI) / 2); // equal power, so the loudness stays even
      from.level = Math.cos((progress * Math.PI) / 2);
      this.applyVolume();
      if (progress === 1) this.finishFade();
    };
    this.fade = { from, to, timer: setInterval(step, 50) };
    step();
  }

  finishFade() {
    if (!this.fade) return;
    clearInterval(this.fade.timer);
    this.fade.to.level = 1;
    this.empty(this.fade.from);
    this.fade = null;
    this.applyVolume();
  }

  empty(deck) {
    deck.element.pause();
    this.release(deck);
    deck.element.removeAttribute("src");
    deck.element.load();
  }

  release(deck) {
    if (deck.url.startsWith("blob:")) URL.revokeObjectURL(deck.url);
    deck.url = "";
  }

  /** Phones allow sound only after a tap. Loading during a tap lets the second element start by itself later. */
  unlock() {
    if (this.unlocked || !settings.crossfade) return;
    this.unlocked = true;
    for (const deck of this.decks) if (deck !== this.active && !deck.url) deck.element.load();
  }

  async play() {
    connect(this.element);
    wakeEffects();
    await this.element.play();
  }

  pause() {
    this.finishFade();
    this.element.pause();
  }

  seek(seconds) {
    this.finishFade();
    this.element.currentTime = Math.max(0, Math.min(seconds, this.duration || seconds));
  }

  setRate(rate) {
    this.rate = rate;
    this.element.playbackRate = rate;
  }

  setMaster(level) {
    this.master = level;
    this.applyVolume();
  }

  applyVolume() {
    for (const deck of [...this.decks, this.videoDeck]) {
      deck.element.volume = Math.max(0, Math.min(1, settings.volume * this.master * deck.level * deck.loudness));
    }
  }
}
