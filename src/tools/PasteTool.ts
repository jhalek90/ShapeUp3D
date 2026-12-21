import * as THREE from 'three';
import { Transform } from '../core/affine';
import { describePayload, PasteError, pastePayload, payloadAnchor, type ClipboardPayload } from '../core/clipboard';
import { TOL, type Vec3 } from '../core/math';
import { inferenceColor, type Inference } from '../inference/InferenceEngine';
import { formatLength, parseLength } from '../units/length';
import type { Overlay } from '../viewport/Overlay';
import { drawInference } from './drawInference';
import { InferenceLocks } from './locks';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';
import { view } from '../viewport/viewTheme';

interface PendingPaste {
  payload: ClipboardPayload;
  unique: boolean;
  /** Cursor in viewport pixels, or null when it isn't over the view (then the view centre is used). */
  cursor: { x: number; y: number } | null;
  /** Called once the paste is placed or cancelled (returns to the previous tool). */
  done: (message?: string) => void;
}

/**
 * Paste: the copied content hangs on the cursor (by the low corner of its bounds)
 * as a live preview, like Move. Click or Enter places it, Esc cancels; snapping,
 * arrow-key axis locks and a typed distance (from where the paste started) work
 * as in Move. The paste is one undo step and becomes the selection.
 */
export class PasteTool implements Tool {
  readonly id = 'paste';
  readonly name = 'Paste';

  private ctx!: ToolContext;
  private pending: PendingPaste | null = null;
  private job: PendingPaste | null = null;
  private anchor: Vec3 | null = null;
  private start: Vec3 | null = null;
  private current: Inference | null = null;
  private last: { x: number; y: number } | null = null;
  private readonly locks = new InferenceLocks();

  /** True while pasted content follows the cursor. */
  get placing(): boolean {
    return this.job !== null;
  }

  /** Sets up the next activation. */
  prepare(p: PendingPaste): void {
    this.pending = p;
  }

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    const job = this.pending;
    this.pending = null;
    if (!job) {
      ctx.setStatus('Nothing to paste: copy something first (Ctrl+C).');
      return;
    }
    this.job = job;
    this.anchor = payloadAnchor(job.payload);
    this.locks.reset();
    ctx.setCursor('copy');
    ctx.setMeasurement('Distance');
    const { width, height } = ctx.viewport.size;
    this.last = job.cursor ?? { x: width / 2, y: height / 2 };
    this.start = this.infer(this.last, false).point;
    ctx.model.beginPreview();
    this.update();
    ctx.setStatus(`Pasting ${describePayload(job.payload)}${job.unique ? ' as unique' : ''}: click to place, or type a distance. Enter places it, Esc cancels, arrows lock an axis.`);
  }

  deactivate(): void {
    this.cancel();
  }

  cancel(message?: string): void {
    const job = this.job;
    if (!job) return;
    this.job = null;
    this.start = null;
    this.current = null;
    this.ctx.model.endPreview();
    this.ctx.setMeasurement('');
    // Back to the previous tool, unless another tool is taking over right now.
    queueMicrotask(() => job.done(message));
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = { x: e.x, y: e.y };
    this.update();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0 || !this.job) return;
    this.last = { x: e.x, y: e.y };
    this.update();
    if (this.current) this.place(this.current.point);
  }

  keyDown(e: KeyboardEvent): boolean {
    if (!this.job) return false;
    if (e.key === 'Enter') {
      if (this.current) this.place(this.current.point);
      return true;
    }
    if (!this.locks.keyDown(e, this.current, this.start)) return false;
    this.update();
    return true;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (!this.locks.keyUp(e)) return false;
    this.update();
    return true;
  }

  enterMeasurement(text: string): void {
    if (!this.job || !this.start || !this.current) return;
    const length = parseLength(text, this.ctx.format.unit);
    const dir = this.current.point.sub(this.start);
    if (length === null) this.ctx.setStatus(`Invalid distance: "${text}"`);
    else if (dir.length() <= TOL) this.ctx.setStatus('Move the cursor to choose a direction, then type the distance.');
    else this.place(this.start.add(dir.normalize().scale(length)));
  }

  draw(o: Overlay): void {
    const cur = this.current;
    if (!cur || !this.start) return;
    if (cur.point.distanceTo(this.start) > TOL) {
      const color = inferenceColor(cur);
      o.line(this.start, cur.point, { color: color ?? view.ink, width: color ? 2 : 1.5, dash: [5, 3] });
    }
    drawInference(o, cur, this.last ? { x: this.last.x, y: this.last.y } : null);
  }

  private infer(at: { x: number; y: number }, withLocks: boolean): Inference {
    const { width, height } = this.ctx.viewport.size;
    const ndc = new THREE.Vector2((at.x / Math.max(1, width)) * 2 - 1, -(at.y / Math.max(1, height)) * 2 + 1);
    return this.ctx.inference.infer({
      x: at.x,
      y: at.y,
      ray: this.ctx.viewport.ray(ndc),
      ...(withLocks && this.start ? { from: this.start, lock: this.locks.lock(this.start) } : {}),
    });
  }

  private update(): void {
    const job = this.job;
    const anchor = this.anchor;
    if (!job || !anchor || !this.last) return;
    // Infer against the model without the preview, so the paste doesn't snap to itself.
    this.ctx.model.showPreview();
    this.current = this.infer(this.last, true);
    const t = Transform.translation(this.current.point.sub(anchor));
    const source = this.ctx.model.documentId;
    // Default scope: a paste changes only the active mesh and adds new definitions (none existing is edited).
    this.ctx.model.showPreview((m, model) => void pastePayload(model, m, job.payload, t, { source, unique: job.unique }));
    if (this.start) this.ctx.setMeasurement('Distance', formatLength(this.current.point.distanceTo(this.start), this.ctx.format));
  }

  private place(point: Vec3): void {
    const job = this.job;
    const anchor = this.anchor;
    if (!job || !anchor) return;
    const t = Transform.translation(point.sub(anchor));
    this.ctx.model.endPreview();
    let message: string;
    try {
      const r = this.ctx.model.transact(job.unique ? 'Paste as Unique' : 'Paste', (m, model) => pastePayload(model, m, job.payload, t, { source: model.documentId, unique: job.unique }));
      const m = this.ctx.model.active;
      this.ctx.selection.set([
        ...r.faceIds.map((id) => m.faces.get(id)!).filter(Boolean),
        ...r.edgeIds.map((id) => m.edges.get(id)!).filter(Boolean),
        ...r.instanceIds.map((id) => m.instances.get(id)!).filter(Boolean),
      ]);
      message = `Pasted ${describePayload(job.payload)}.`;
    } catch (err) {
      if (!(err instanceof PasteError)) {
        this.cancel();
        throw err;
      }
      message = err.message;
    }
    this.cancel(message);
  }
}
