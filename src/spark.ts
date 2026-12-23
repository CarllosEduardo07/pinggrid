import { h } from "./dom.ts";

/** Enough for a maximised pane on a wide screen. */
const MAX_SAMPLES = 400;
/** Width of a bar plus the gap after it, in CSS pixels. */
const STEP = 4;
const GAP = 1;
/** Failures are stored as this. */
const FAILED = -1;

/**
 * The recent reply times of one address as bars: the newest on the right,
 * failures as full red bars, slow replies in amber. A canvas costs far less
 * than an element per bar.
 */
export class Spark {
  readonly el = h("canvas", { class: "spark", "aria-hidden": "true" });
  private samples: number[] = [];
  private slowMs = 0;

  push(ms: number | null) {
    this.samples.push(ms ?? FAILED);
    if (this.samples.length > MAX_SAMPLES) this.samples.splice(0, this.samples.length - MAX_SAMPLES);
  }

  clear() {
    this.samples = [];
  }

  setSlow(ms: number) {
    this.slowMs = ms;
  }

  draw() {
    const { clientWidth: width, clientHeight: height } = this.el;
    if (width === 0 || height === 0) return;
    const ratio = devicePixelRatio || 1;
    const [w, hgt] = [Math.round(width * ratio), Math.round(height * ratio)];
    if (this.el.width !== w || this.el.height !== hgt) [this.el.width, this.el.height] = [w, hgt];
    const context = this.el.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);

    const style = getComputedStyle(this.el);
    const color = (name: string) => style.getPropertyValue(name).trim();
    const visible = this.samples.slice(-Math.floor(width / STEP));
    // Scaled to what is on screen, so small changes still show. The slow
    // limit only joins the scale when replies come close to it.
    const highest = Math.max(0, ...visible);
    const near = this.slowMs > 0 && highest > this.slowMs * 0.6;
    const top = Math.max(highest * 1.25, near ? this.slowMs * 1.15 : 0, 4);
    const left = width - visible.length * STEP;

    visible.forEach((sample, i) => {
      const x = left + i * STEP;
      if (sample === FAILED) {
        context.fillStyle = color("--spark-fail");
        context.fillRect(x, 0, STEP - GAP, height);
        return;
      }
      const bar = Math.max(2, (sample / top) * (height - 2));
      context.fillStyle = color(this.slowMs > 0 && sample > this.slowMs ? "--spark-slow" : "--spark-ok");
      context.fillRect(x, height - bar, STEP - GAP, bar);
    });

    if (near) {
      const y = Math.round(height - (this.slowMs / top) * (height - 2)) + 0.5;
      context.strokeStyle = color("--spark-limit");
      context.setLineDash([3, 3]);
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(width, y);
      context.stroke();
    }
  }
}
