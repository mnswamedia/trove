/**
 * Decides which song comes next. It knows only paths and has no browser code.
 *
 * - `list` is where playback started from: a folder, a playlist or search results.
 * - `upNext` holds the songs the user queued by hand. They play first and then leave the queue.
 */
export class PlayQueue {
  constructor(upNext, random = Math.random) {
    this.upNext = upNext; // { peek(), take(), putBack(path) }
    this.random = random;
    this.list = [];
    this.order = []; // positions in `list`, shuffled or not
    this.position = -1;
    this.current = null;
    this.history = [];
    this.shuffle = false;
    this.repeat = "off"; // off | all | one
  }

  playFrom(paths, path) {
    this.remember();
    this.list = [...paths];
    this.current = path;
    this.arrange(this.list.indexOf(path));
  }

  /** Orders the list. When shuffling, the current song goes first and the rest is mixed once. */
  arrange(currentIndex) {
    this.order = this.list.map((_, index) => index);
    this.position = currentIndex;
    if (!this.shuffle) return;
    const rest = this.order.filter((index) => index !== currentIndex);
    for (let i = rest.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    this.order = currentIndex >= 0 ? [currentIndex, ...rest] : rest;
    this.position = currentIndex >= 0 ? 0 : -1;
  }

  setShuffle(on) {
    this.shuffle = on;
    this.arrange(this.order[this.position] ?? this.list.indexOf(this.current));
  }

  remember(fromQueue = false) {
    if (!this.current) return;
    this.history.push({ path: this.current, position: this.position, list: this.list, order: this.order, fromQueue: Boolean(this.playingQueued) });
    if (this.history.length > 200) this.history.shift();
    this.playingQueued = fromQueue;
  }

  /** What `next` would return, without moving. */
  peek({ ended = false } = {}) {
    if (ended && this.repeat === "one") return this.current;
    const queued = this.upNext.peek();
    if (queued) return queued;
    const next = this.order[this.position + 1];
    if (next !== undefined) return this.list[next];
    return this.repeat !== "off" && this.list.length ? this.list[this.order[0]] : null;
  }

  /** `ended` is true when the song finished by itself. Only then does "repeat one" play it again. */
  next({ ended = false } = {}) {
    if (ended && this.repeat === "one") return this.current;
    if (this.upNext.peek()) {
      this.remember(true);
      this.current = this.upNext.take();
      return this.current;
    }
    let position = this.position + 1;
    if (position >= this.order.length) {
      if (this.repeat === "off" || !this.list.length) return null;
      position = 0;
    }
    this.remember();
    this.position = position;
    this.current = this.list[this.order[position]];
    return this.current;
  }

  previous() {
    const last = this.history.pop();
    if (last) {
      if (this.playingQueued) this.upNext.putBack(this.current);
      this.current = last.path;
      this.position = last.position;
      this.list = last.list;
      this.order = last.order;
      this.playingQueued = last.fromQueue;
      return this.current;
    }
    if (this.position <= 0) return null;
    this.position -= 1;
    this.current = this.list[this.order[this.position]];
    return this.current;
  }

  /** Adds songs at the end of the list, for when it runs out. */
  extend(paths) {
    const start = this.list.length;
    this.list = [...this.list, ...paths];
    this.order = [...this.order, ...paths.map((_, index) => start + index)];
  }

  /** The last songs that were played, for not repeating them. */
  recent(limit = 50) {
    return [this.current, ...this.history.slice(-limit).map((entry) => entry.path)];
  }

  /** Songs that follow in the list, for the "Up Next" view. */
  upcoming(limit = 50) {
    return this.order.slice(this.position + 1, this.position + 1 + limit).map((index) => this.list[index]);
  }

  save() {
    const { list, order, position, current, shuffle, repeat } = this;
    return { list, order, position, current, shuffle, repeat };
  }

  restore(saved) {
    if (!saved?.current || !Array.isArray(saved.list) || saved.order?.length !== saved.list.length) return;
    const { list, order, position, current, shuffle, repeat } = saved;
    Object.assign(this, { list, order, position, current, shuffle, repeat });
  }
}
