import type { OverlayFrame, SceneFrame } from '../../core/index.ts';

const LABEL_FONT = 11;

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export class CanvasRenderer {
  readonly scene: HTMLCanvasElement;
  readonly overlay: HTMLCanvasElement;
  private readonly sctx: CanvasRenderingContext2D;
  private readonly octx: CanvasRenderingContext2D;
  private dpr = 1;
  private width = 0;
  private height = 0;

  constructor(host: HTMLElement) {
    const doc = host.ownerDocument;
    this.scene = doc.createElement('canvas');
    this.overlay = doc.createElement('canvas');
    for (const [canvas, z] of [[this.scene, 0], [this.overlay, 1]] as const) {
      canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;display:block;z-index:${z};`;
      host.appendChild(canvas);
    }
    const s = this.scene.getContext('2d');
    const o = this.overlay.getContext('2d');
    if (!s || !o) throw new Error('Canvas 2D is not available');
    this.sctx = s;
    this.octx = o;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    for (const canvas of [this.scene, this.overlay]) {
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    }
  }

  private snap(v: number): number {
    return (Math.round(v * this.dpr) + 0.5) / this.dpr;
  }

  private px(v: number): number {
    return Math.round(v * this.dpr) / this.dpr;
  }

  drawScene(f: SceneFrame): void {
    const ctx = this.sctx;
    const t = f.theme;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = t.background;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, f.plotWidth, f.timeAxisTop);
    ctx.clip();
    this.drawRegions(f);
    this.drawGrid(f);
    if (f.selection) {
      ctx.fillStyle = t.selection;
      ctx.fillRect(this.px(f.selection.x - f.selection.width / 2), 0, Math.max(1, this.px(f.selection.width)), f.timeAxisTop);
    }
    if (f.volume) this.drawVolume(f);
    if (f.study) this.drawStudy(f);
    if (f.chartType === 'candles') this.drawCandles(f);
    else this.drawLine(f);
    if (f.lines.length) this.drawLines(f);
    if (f.compare) this.drawCompare(f);
    this.drawMarkers(f);
    if (f.replayX !== null) this.drawReplay(f, f.replayX);
    if (f.lastPrice) {
      ctx.strokeStyle = f.lastPrice.color;
      ctx.globalAlpha = 0.55;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(0, this.snap(f.lastPrice.y));
      ctx.lineTo(f.plotWidth, this.snap(f.lastPrice.y));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
    this.drawAxes(f);
    this.drawTitle(f);
    if (f.status) this.drawStatus(f, f.status);
  }

  private drawRegions(f: SceneFrame): void {
    const ctx = this.sctx;
    ctx.font = `500 10px ${f.theme.fontFamily}`;
    ctx.textBaseline = 'top';
    for (const r of f.regions) {
      ctx.fillStyle = r.color;
      ctx.fillRect(r.x1, f.main.top, r.x2 - r.x1, f.timeAxisTop - f.main.top);
      if (r.label && r.x2 - r.x1 > 40) {
        ctx.fillStyle = f.theme.textMuted;
        ctx.fillText(r.label, r.x1 + 4, f.main.top + f.main.height - 14);
      }
    }
  }

  private drawGrid(f: SceneFrame): void {
    const ctx = this.sctx;
    ctx.strokeStyle = f.theme.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const l of f.priceLabels) {
      const y = this.snap(l.pos);
      ctx.moveTo(0, y);
      ctx.lineTo(f.plotWidth, y);
    }
    for (const l of f.timeLabels) {
      const x = this.snap(l.pos);
      ctx.moveTo(x, 0);
      ctx.lineTo(x, f.timeAxisTop);
    }
    ctx.stroke();
  }

  private drawVolume(f: SceneFrame): void {
    const ctx = this.sctx;
    const pane = f.volume!;
    const bottom = pane.top + pane.height;
    const w = Math.max(1, f.bodyWidth);
    for (const up of [true, false]) {
      ctx.fillStyle = up ? f.theme.upVolume : f.theme.downVolume;
      ctx.beginPath();
      for (const c of f.candles) {
        if (c.up !== up || !c.hasVolume) continue;
        const x = this.px(c.x - w / 2);
        const y = this.px(c.volumeY);
        ctx.rect(x, y, Math.max(1 / this.dpr, this.px(w)), Math.max(1 / this.dpr, bottom - y));
      }
      ctx.fill();
    }
  }

  private drawCandles(f: SceneFrame): void {
    const ctx = this.sctx;
    const w = f.bodyWidth;
    for (const up of [true, false]) {
      const color = up ? f.theme.up : f.theme.down;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const c of f.candles) {
        if (c.up !== up) continue;
        const x = this.snap(c.x);
        ctx.moveTo(x, this.px(c.highY));
        ctx.lineTo(x, this.px(c.lowY));
      }
      ctx.stroke();
      if (w <= 1) continue;
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const c of f.candles) {
        if (c.up !== up) continue;
        const top = this.px(Math.min(c.openY, c.closeY));
        const h = Math.max(1 / this.dpr, this.px(Math.abs(c.closeY - c.openY)));
        ctx.rect(this.px(c.x - w / 2), top, this.px(w), h);
      }
      ctx.fill();
    }
  }

  private drawLine(f: SceneFrame): void {
    if (f.candles.length === 0) return;
    const ctx = this.sctx;
    const bottom = f.main.top + f.main.height;
    ctx.beginPath();
    f.candles.forEach((c, i) => (i === 0 ? ctx.moveTo(c.x, c.closeY) : ctx.lineTo(c.x, c.closeY)));
    ctx.strokeStyle = f.theme.line;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.stroke();
    const last = f.candles[f.candles.length - 1];
    ctx.lineTo(last.x, bottom);
    ctx.lineTo(f.candles[0].x, bottom);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, f.main.top, 0, bottom);
    g.addColorStop(0, f.theme.lineFill);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fill();
  }

  private drawLines(f: SceneFrame): void {
    const ctx = this.sctx;
    ctx.lineJoin = 'round';
    for (const l of f.lines) {
      if (l.points.length < 2) continue;
      ctx.beginPath();
      l.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = l.color;
      ctx.lineWidth = l.width ?? 1.5;
      ctx.setLineDash(l.dash ? [...l.dash] : []);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  private drawCompare(f: SceneFrame): void {
    const c = f.compare!;
    if (c.points.length < 2) return;
    const ctx = this.sctx;
    ctx.beginPath();
    c.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.strokeStyle = c.color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    const [lx, ly] = c.points[c.points.length - 1];
    ctx.font = `600 10px ${f.theme.fontFamily}`;
    ctx.fillStyle = c.color;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'right';
    ctx.fillText(c.label, Math.min(lx, f.plotWidth - 4), ly - 4);
    ctx.textAlign = 'left';
  }

  private drawMarkers(f: SceneFrame): void {
    const ctx = this.sctx;
    for (const m of f.markers) {
      ctx.fillStyle = m.color;
      ctx.beginPath();
      const s = 4;
      if (m.position === 'above') {
        ctx.moveTo(m.x - s, m.y - s);
        ctx.lineTo(m.x + s, m.y - s);
        ctx.lineTo(m.x, m.y + 1);
      } else {
        ctx.moveTo(m.x - s, m.y + s);
        ctx.lineTo(m.x + s, m.y + s);
        ctx.lineTo(m.x, m.y - 1);
      }
      ctx.closePath();
      ctx.fill();
    }
  }

  private drawStudy(f: SceneFrame): void {
    const s = f.study!;
    const ctx = this.sctx;
    ctx.strokeStyle = f.theme.axisBorder;
    ctx.beginPath();
    ctx.moveTo(0, this.snap(s.pane.top));
    ctx.lineTo(f.plotWidth, this.snap(s.pane.top));
    ctx.stroke();
    ctx.font = `500 10px ${f.theme.fontFamily}`;
    ctx.textBaseline = 'bottom';
    const taken: [number, number][] = [[s.pane.top + 4, s.pane.top + 18]];
    const free = (top: number) => top >= s.pane.top && top + 11 <= s.pane.top + s.pane.height && taken.every(([a, z]) => top + 11 <= a || top >= z);
    for (const b of s.bands) {
      ctx.strokeStyle = b.color;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(0, this.snap(b.y));
      ctx.lineTo(f.plotWidth, this.snap(b.y));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = b.color;
      const top = [b.y - 13, b.y + 2].find(free);
      if (top === undefined) continue;
      taken.push([top, top + 11]);
      ctx.fillText(b.label, 6, top + 11);
    }
    if (s.points.length > 1) {
      ctx.beginPath();
      s.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.textBaseline = 'top';
    ctx.font = `600 10px ${f.theme.fontFamily}`;
    ctx.fillStyle = f.theme.textMuted;
    ctx.fillText(s.label, 8, s.pane.top + 6);
    ctx.fillStyle = s.color;
    ctx.fillText(s.valueLabel, 8 + ctx.measureText(s.label).width + 8, s.pane.top + 6);
  }

  private drawReplay(f: SceneFrame, x: number): void {
    const ctx = this.sctx;
    ctx.fillStyle = 'rgba(31, 95, 168, 0.05)';
    ctx.fillRect(x, 0, f.plotWidth - x, f.timeAxisTop);
    ctx.strokeStyle = f.theme.accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(this.snap(x), 0);
    ctx.lineTo(this.snap(x), f.timeAxisTop);
    ctx.stroke();
  }

  private drawAxes(f: SceneFrame): void {
    const ctx = this.sctx;
    const t = f.theme;
    ctx.fillStyle = t.background;
    ctx.fillRect(f.plotWidth, 0, f.width - f.plotWidth, f.height);
    ctx.fillRect(0, f.timeAxisTop, f.plotWidth, f.height - f.timeAxisTop);
    ctx.strokeStyle = t.axisBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(this.snap(f.plotWidth), 0);
    ctx.lineTo(this.snap(f.plotWidth), f.height);
    ctx.moveTo(0, this.snap(f.timeAxisTop));
    ctx.lineTo(f.width, this.snap(f.timeAxisTop));
    ctx.stroke();
    ctx.font = `500 ${LABEL_FONT}px ${t.fontFamily}`;
    ctx.fillStyle = t.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const l of f.priceLabels) {
      if (l.pos < 8 || l.pos > f.main.top + f.main.height - 6) continue;
      ctx.fillText(l.label, f.plotWidth + 8, l.pos);
    }
    if (f.study) {
      ctx.fillStyle = t.textMuted;
      for (const l of f.study.ticks) {
        if (l.pos < f.study.pane.top + 8 || l.pos > f.study.pane.top + f.study.pane.height - 4) continue;
        ctx.fillText(l.label, f.plotWidth + 8, l.pos);
      }
    }
    ctx.textAlign = 'center';
    for (const l of f.timeLabels) {
      if (l.pos < 16 || l.pos > f.plotWidth - 16) continue;
      ctx.fillStyle = l.major ? t.text : t.textMuted;
      ctx.font = `${l.major ? 600 : 500} ${LABEL_FONT}px ${t.fontFamily}`;
      ctx.fillText(l.label, l.pos, f.timeAxisTop + (f.height - f.timeAxisTop) / 2);
    }
    ctx.textAlign = 'left';
    if (f.lastPrice && f.lastPrice.y > 0 && f.lastPrice.y < f.main.top + f.main.height) {
      this.axisTag(ctx, f.plotWidth, f.width - f.plotWidth, f.lastPrice.y, f.lastPrice.label, f.lastPrice.color, '#ffffff', t.fontFamily);
    }
  }

  private axisTag(
    ctx: CanvasRenderingContext2D,
    x: number,
    w: number,
    y: number,
    label: string,
    bg: string,
    fg: string,
    font: string,
  ): void {
    const h = 20;
    ctx.fillStyle = bg;
    roundRect(ctx, x + 2, y - h / 2, w - 4, h, 3);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = `600 ${LABEL_FONT}px ${font}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 8, y);
  }

  private drawTitle(f: SceneFrame): void {
    if (!f.title || f.main.top < 26) return;
    const ctx = this.sctx;
    ctx.font = `600 12px ${f.theme.fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = f.theme.text;
    ctx.fillText(f.title, 12, 16);
    if (!f.badge) return;
    const x = 12 + ctx.measureText(f.title).width + 10;
    ctx.font = `700 9px ${f.theme.fontFamily}`;
    const w = ctx.measureText(f.badge.label).width + 12;
    ctx.strokeStyle = f.badge.color;
    ctx.globalAlpha = 0.9;
    roundRect(ctx, x, 8, w, 16, 3);
    ctx.stroke();
    ctx.fillStyle = f.badge.color;
    ctx.fillText(f.badge.label, x + 6, 16.5);
    ctx.globalAlpha = 1;
  }

  private drawStatus(f: SceneFrame, text: string): void {
    const ctx = this.sctx;
    if (f.candles.length) {
      ctx.fillStyle = 'rgba(251, 250, 247, 0.6)';
      ctx.fillRect(0, 0, f.plotWidth, f.timeAxisTop);
    }
    ctx.font = `500 13px ${f.theme.fontFamily}`;
    ctx.fillStyle = f.theme.textMuted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, f.plotWidth / 2, f.timeAxisTop / 2);
    ctx.textAlign = 'left';
  }

  drawOverlay(f: OverlayFrame): void {
    const ctx = this.octx;
    const t = f.theme;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    if (f.legend) {
      ctx.font = `500 11px ${t.fontFamily}`;
      ctx.textBaseline = 'middle';
      let x = 12;
      const y = f.legendTop + 6;
      for (const item of f.legend.items) {
        ctx.fillStyle = t.textMuted;
        ctx.fillText(item.label, x, y);
        x += ctx.measureText(item.label).width + 4;
        ctx.fillStyle = item.color ?? t.text;
        ctx.fillText(item.value, x, y);
        x += ctx.measureText(item.value).width + 10;
        if (x > f.plotWidth - 40) break;
      }
    }
    const c = f.crosshair;
    if (!c) return;
    ctx.strokeStyle = t.crosshair;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(this.snap(c.x), 0);
    ctx.lineTo(this.snap(c.x), c.timeAxisTop);
    ctx.moveTo(0, this.snap(c.y));
    ctx.lineTo(f.plotWidth, this.snap(c.y));
    ctx.stroke();
    ctx.setLineDash([]);
    if (c.priceLabel) this.axisTag(ctx, f.plotWidth, f.width - f.plotWidth, c.y, c.priceLabel, t.crosshairLabel, t.crosshairLabelText, t.fontFamily);
    ctx.font = `600 ${LABEL_FONT}px ${t.fontFamily}`;
    const w = ctx.measureText(c.timeLabel).width + 16;
    const x = Math.min(f.plotWidth - w, Math.max(0, c.x - w / 2));
    ctx.fillStyle = t.crosshairLabel;
    roundRect(ctx, x, c.timeAxisTop + 3, w, f.height - c.timeAxisTop - 6, 3);
    ctx.fill();
    ctx.fillStyle = t.crosshairLabelText;
    ctx.textBaseline = 'middle';
    ctx.fillText(c.timeLabel, x + 8, c.timeAxisTop + (f.height - c.timeAxisTop) / 2);
  }

  destroy(): void {
    for (const canvas of [this.scene, this.overlay]) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.remove();
    }
  }
}
