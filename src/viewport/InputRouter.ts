import type { ToolPointerEvent } from '../tools/Tool';
import type { ToolManager } from '../tools/ToolManager';
import type { ViewportWidget } from './ViewCube';
import type { Viewport } from './Viewport';

const MIDDLE = 1;
const DOUBLE_CLICK_MS = 350;
const DOUBLE_CLICK_PX = 6;

/**
 * Routes mouse input on the viewport. The middle button and wheel always
 * navigate (so they work mid-operation in any tool); left and right go to the
 * active tool, except presses on a widget (the view cube), which it keeps.
 *
 * Uses mouse events rather than pointer events because pointer events don't fire
 * pointerdown for a second button pressed while another is held.
 */
export class InputRouter {
  /** A widget that took the current press; it gets the moves and the release. */
  private widget: ViewportWidget | null = null;
  /** A middle-button drag is in progress (the Orbit/Pan/Zoom tools' left drags go through the tool). */
  private middleNav = false;
  /** Buttons pressed on the canvas whose release the tool should see. */
  private toolButtons = new Set<number>();
  private lastMiddleDown = { time: -Infinity, x: 0, y: 0 };

  constructor(
    private readonly viewport: Viewport,
    private readonly tools: ToolManager,
  ) {
    const canvas = viewport.canvas;
    canvas.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('mouseup', this.onMouseUp);
    canvas.addEventListener('dblclick', this.onDoubleClick);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private toolEvent(e: MouseEvent, button = e.button): ToolPointerEvent {
    const { x, y, ndc } = this.viewport.toViewport(e.clientX, e.clientY);
    return {
      x,
      y,
      ndc,
      ray: this.viewport.ray(ndc),
      button,
      clicks: e.detail,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
    };
  }

  private onMouseDown = (e: MouseEvent): void => {
    // Clicking the view ends any typing in the Measurements box.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();

    const { x, y, ndc } = this.viewport.toViewport(e.clientX, e.clientY);
    const nav = this.viewport.navigator;
    if (e.button === MIDDLE) {
      e.preventDefault(); // stop Windows auto-scroll
      const last = this.lastMiddleDown;
      if (e.timeStamp - last.time < DOUBLE_CLICK_MS && Math.hypot(x - last.x, y - last.y) < DOUBLE_CLICK_PX) {
        // Double-click the wheel: pivot on the geometry under the cursor and centre the view on it
        // (over empty space: back to the "Orbit around" rule).
        this.lastMiddleDown.time = -Infinity;
        this.middleNav = false;
        nav.endDrag();
        const pivot = nav.setPivotAt(ndc);
        if (pivot) this.viewport.camera.centerOn(pivot);
        return;
      }
      this.lastMiddleDown = { time: e.timeStamp, x, y };
      // Alt+middle: set the pivot here, then orbit around it if the mouse moves.
      if (e.altKey) nav.setPivotAt(ndc);
      nav.beginDrag(x, y, ndc, e.shiftKey ? 'pan' : 'orbit');
      this.middleNav = true;
      return;
    }
    const widget = this.viewport.widgets.find((w) => w.hitTest(x, y));
    if (widget && e.button === 0 && this.toolButtons.size === 0) {
      this.widget = widget;
      widget.down(x, y);
      return;
    }
    this.toolButtons.add(e.button);
    this.tools.pointerDown(this.toolEvent(e));
  };

  private onMouseMove = (e: MouseEvent): void => {
    const { x, y } = this.viewport.toViewport(e.clientX, e.clientY);
    if (this.middleNav) {
      this.viewport.navigator.move(x, y, e.shiftKey ? 'pan' : 'orbit');
      return;
    }
    if (this.widget) {
      this.widget.move(x, y);
      return;
    }
    const overCanvas = e.target === this.viewport.canvas;
    let overWidget = false;
    for (const w of this.viewport.widgets) {
      const hit = overCanvas && this.toolButtons.size === 0 && w.hitTest(x, y);
      w.hover(hit ? x : null, y);
      overWidget ||= hit;
    }
    // Hover moves only over the canvas; drags that started on it follow anywhere.
    if (this.toolButtons.size > 0 || (overCanvas && !overWidget)) {
      this.tools.pointerMove(this.toolEvent(e, -1));
    }
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (e.button === MIDDLE) {
      if (this.middleNav) this.viewport.navigator.endDrag();
      this.middleNav = false;
      return;
    }
    if (this.widget && e.button === 0) {
      const { x, y } = this.viewport.toViewport(e.clientX, e.clientY);
      const w = this.widget;
      this.widget = null;
      w.up(x, y);
      return;
    }
    if (!this.toolButtons.delete(e.button)) return;
    this.tools.pointerUp(this.toolEvent(e));
  };

  private onDoubleClick = (e: MouseEvent): void => {
    if (e.button !== 0) return;
    const { x, y } = this.viewport.toViewport(e.clientX, e.clientY);
    if (this.viewport.widgets.some((w) => w.hitTest(x, y))) return;
    this.tools.doubleClick(this.toolEvent(e));
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    // Normalize line/page deltas to pixels.
    const scale = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? this.viewport.canvas.clientHeight : 1;
    const { ndc } = this.viewport.toViewport(e.clientX, e.clientY);
    this.viewport.navigator.wheel(ndc, e.deltaY * scale);
  };
}
