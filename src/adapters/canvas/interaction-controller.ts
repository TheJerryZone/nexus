import type { ChartEngine } from '../../core/index.ts';

interface PointerState {
  x: number;
  y: number;
  startX: number;
  startY: number;
  type: string;
  startedAt: number;
}

type Mode = 'idle' | 'pan' | 'pinch' | 'price';

export type TouchPolicy = 'none' | 'pan-y';

const TAP_DISTANCE = 6;
const TAP_DURATION = 350;

export class InteractionController {
  private readonly pointers = new Map<number, PointerState>();
  private mode: Mode = 'idle';
  private moved = false;
  private pinchDistance = 0;
  private pinchMid = 0;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly target: HTMLElement,
    private readonly engine: ChartEngine,
    touchPolicy: TouchPolicy = 'none',
  ) {
    target.tabIndex = target.tabIndex >= 0 ? target.tabIndex : 0;
    target.style.touchAction = touchPolicy;
    target.style.outline = 'none';
    this.listen('pointerdown', this.onDown as EventListener);
    this.listen('pointermove', this.onMove as EventListener);
    this.listen('pointerup', this.onUp as EventListener);
    this.listen('pointercancel', this.onCancel as EventListener);
    this.listen('pointerleave', this.onLeave as EventListener);
    this.listen('wheel', this.onWheel as EventListener, { passive: false });
    this.listen('dblclick', this.onDoubleClick as EventListener);
    this.listen('keydown', this.onKey as EventListener);
  }

  get listenerCount(): number {
    return this.cleanups.length;
  }

  private listen(type: string, handler: EventListener, options?: AddEventListenerOptions): void {
    this.target.addEventListener(type, handler, options);
    this.cleanups.push(() => this.target.removeEventListener(type, handler, options));
  }

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = this.target.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private onDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const { x, y } = this.local(e);
    this.target.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x, y, startX: x, startY: y, type: e.pointerType, startedAt: e.timeStamp });
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.mode = 'pinch';
      this.pinchDistance = Math.hypot(a.x - b.x, a.y - b.y);
      this.pinchMid = (a.x + b.x) / 2;
      this.moved = true;
      this.engine.pointerLeave();
      return;
    }
    this.moved = false;
    this.mode = x > this.engine.viewport.layout.plotWidth ? 'price' : 'pan';
    if (e.pointerType !== 'mouse') this.engine.pointerMove(x, y);
  };

  private onMove = (e: PointerEvent): void => {
    const { x, y } = this.local(e);
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') this.engine.pointerMove(x, y);
      return;
    }
    const dx = x - p.x;
    const dy = y - p.y;
    p.x = x;
    p.y = y;
    if (this.mode === 'pinch') {
      const [a, b] = [...this.pointers.values()];
      if (!a || !b) return;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = (a.x + b.x) / 2;
      if (this.pinchDistance > 0 && distance > 0) this.engine.zoomAt(mid, distance / this.pinchDistance);
      this.engine.panBy(mid - this.pinchMid);
      this.pinchDistance = distance;
      this.pinchMid = mid;
      return;
    }
    if (!this.moved && Math.hypot(x - p.startX, y - p.startY) > TAP_DISTANCE) this.moved = true;
    if (!this.moved) return;
    if (this.mode === 'price') this.engine.scalePriceBy(Math.exp(dy * 0.006));
    else {
      this.engine.panBy(dx);
      if (p.type === 'mouse') this.engine.pointerMove(x, y);
      else this.engine.pointerLeave();
    }
  };

  private onUp = (e: PointerEvent): void => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    this.target.releasePointerCapture?.(e.pointerId);
    if (this.pointers.size > 0) {
      this.mode = 'pan';
      return;
    }
    const tap = !this.moved && e.timeStamp - p.startedAt < TAP_DURATION;
    if (tap && this.mode === 'pan') {
      const { x, y } = this.local(e);
      this.engine.selectAt(x);
      if (p.type !== 'mouse') this.engine.pointerMove(x, y);
    }
    this.mode = 'idle';
  };

  private onCancel = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) this.mode = 'idle';
  };

  private onLeave = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' && !this.pointers.has(e.pointerId)) this.engine.pointerLeave();
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const { x } = this.local(e);
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dx = e.deltaX * scale;
    const dy = e.deltaY * scale;
    if (x > this.engine.viewport.layout.plotWidth) {
      this.engine.scalePriceBy(Math.exp(dy * 0.002));
      return;
    }
    if (Math.abs(dx) > Math.abs(dy) || e.shiftKey) this.engine.panBy(-(Math.abs(dx) > Math.abs(dy) ? dx : dy));
    else this.engine.zoomAt(x, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)));
  };

  private onDoubleClick = (): void => {
    this.engine.resetView();
  };

  private onKey = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const width = this.engine.viewport.layout.plotWidth;
    const handled = (() => {
      switch (e.key) {
        case 'ArrowLeft':
          if (e.shiftKey) this.engine.panBy(width * 0.15);
          else this.engine.selectRelative(-1);
          return true;
        case 'ArrowRight':
          if (e.shiftKey) this.engine.panBy(-width * 0.15);
          else this.engine.selectRelative(1);
          return true;
        case '+':
        case '=':
          this.engine.zoomAt(width, 1.2);
          return true;
        case '-':
        case '_':
          this.engine.zoomAt(width, 1 / 1.2);
          return true;
        case 'Home':
        case '0':
          this.engine.resetView();
          return true;
        case 'End':
          this.engine.scrollToRealtime();
          return true;
        case 'PageUp':
          this.engine.panBy(width * 0.8);
          return true;
        case 'PageDown':
          this.engine.panBy(-width * 0.8);
          return true;
        case 'Escape':
          this.engine.select(null);
          return true;
        default:
          return false;
      }
    })();
    if (handled) e.preventDefault();
  };

  destroy(): void {
    for (const off of this.cleanups.splice(0)) off();
    this.pointers.clear();
  }
}
