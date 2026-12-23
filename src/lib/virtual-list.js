/**
 * Draws only the rows that are on screen. All rows have the same height, so the position of a row is
 * index * rowHeight and nothing needs measuring.
 */
export class VirtualList {
  constructor(scroller, { rowHeight, create, update, overscan = 6 }) {
    Object.assign(this, { scroller, rowHeight, create, update, overscan });
    this.items = [];
    this.rows = new Map(); // index -> element
    this.spare = [];
    this.canvas = document.createElement("div");
    this.canvas.className = "relative w-full";
    this.canvas.setAttribute("role", "list");
    scroller.append(this.canvas);
    scroller.addEventListener("scroll", () => this.draw(), { passive: true });
    new ResizeObserver(() => this.draw()).observe(scroller);
  }

  /** Shows a new list. The scroll position stays unless `top` is set. */
  setItems(items, { top = false } = {}) {
    this.items = items;
    this.canvas.style.height = `${items.length * this.rowHeight}px`;
    if (top) this.scroller.scrollTop = 0;
    this.refresh();
  }

  /** Redraws the visible rows, for example after a song was liked. */
  refresh() {
    this.draw();
    for (const [index, row] of this.rows) this.fill(row, index);
  }

  draw() {
    const { scrollTop, clientHeight } = this.scroller;
    if (!clientHeight) return;
    const first = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.overscan);
    const last = Math.min(this.items.length, Math.ceil((scrollTop + clientHeight) / this.rowHeight) + this.overscan);
    for (const [index, row] of this.rows) {
      if (index >= first && index < last) continue;
      row.hidden = true;
      this.rows.delete(index);
      this.spare.push(row);
    }
    for (let index = first; index < last; index += 1) {
      if (this.rows.has(index)) continue;
      const row = this.spare.pop() || this.canvas.appendChild(this.create());
      row.hidden = false;
      row.style.transform = `translateY(${index * this.rowHeight}px)`;
      this.rows.set(index, row);
      this.fill(row, index);
    }
  }

  fill(row, index) {
    row.item = this.items[index];
    row.setAttribute("role", "listitem");
    row.setAttribute("aria-posinset", index + 1);
    row.setAttribute("aria-setsize", this.items.length);
    this.update(row, row.item, index);
  }

  /** Scrolls just enough to show a row that is below the visible part. */
  reveal(index) {
    const hidden = (index + 1) * this.rowHeight - this.scroller.scrollTop - this.scroller.clientHeight;
    if (index >= 0 && hidden > 0) this.scroller.scrollTop += hidden;
  }

  scrollTo(index) {
    const middle = (this.scroller.clientHeight - this.rowHeight) / 2;
    this.scroller.scrollTop = Math.max(0, index * this.rowHeight - middle);
  }
}
