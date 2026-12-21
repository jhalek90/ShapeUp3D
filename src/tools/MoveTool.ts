import { TOL, Vec3 } from '../core/math';
import { Transform } from '../core/affine';
import type { Mesh } from '../core/Mesh';
import type { Model } from '../core/Model';
import type { SnapExclusion } from '../core/scene';
import { inferenceColor, type Inference } from '../inference/InferenceEngine';
import { parseArray } from '../units/angle';
import { formatLength, parseLength, parseLengthList, type LengthUnit } from '../units/length';
import type { Overlay } from '../viewport/Overlay';
import { drawInference } from './drawInference';
import { CtrlTap, InferenceLocks } from './locks';
import { hoverTarget, lockedTarget, movingExclusion, targetsAt, transformTargets, type Targets } from './targets';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';
import { view } from '../viewport/viewTheme';

const DRAG_PX = 6;

/** What can be typed into the Measurements box while moving. */
export type MoveInput =
  | { kind: 'distance'; length: number }
  /** "10,20,5" or "<10,20,5>": a vector from the from point. */
  | { kind: 'vector'; vector: Vec3 }
  /** "[10,20,5]": the world point the from point goes to. */
  | { kind: 'point'; point: Vec3 };

/** Parses typed Move input (SketchUp's forms); empty vector entries are 0. Null if invalid. */
export function parseMoveInput(text: string, unit: LengthUnit): MoveInput | null {
  const t = text.trim();
  const bracket = /^\[(.*)\]$/.exec(t);
  const angle = /^<(.*)>$/.exec(t);
  const inner = bracket?.[1] ?? angle?.[1] ?? t;
  if (bracket || angle || /[,;]/.test(t)) {
    const list = parseLengthList(inner, unit);
    if (!list || list.length !== 3) return null;
    const v = new Vec3(list[0] ?? 0, list[1] ?? 0, list[2] ?? 0);
    return bracket ? { kind: 'point', point: v } : { kind: 'vector', vector: v };
  }
  const length = parseLength(t, unit);
  return length === null ? null : { kind: 'distance', length };
}

/**
 * Move / Copy: moves the selection (or the entity under the cursor) from one point
 * to another; connected geometry stretches. Ctrl toggles copying.
 *
 * Click 1 picks the "from" point (snapped like drawing: endpoints, midpoints, edges,
 * faces, centres, axes); the selection then rides on the cursor by that point, and
 * click 2 picks the "to" point. The move is exactly to − from, so snapping both
 * clicks to features lines them up (corner onto corner). While moving, the moving
 * geometry is left out of snapping so it can't snap to itself; a copy may snap to
 * its original. With nothing selected, click 1 moves whatever is under the cursor.
 *
 * Typed input after click 1: a distance along the current direction ("25"), a vector
 * ("10,20,5" or "<10,20,5>") or a world point for the from point ("[10,20,5]").
 * After a copy, type "x5" for 5 copies or "/5" to divide.
 */
export class MoveTool implements Tool {
  readonly id = 'move';
  readonly name = 'Move';
  readonly shortcut = 'M';

  private ctx!: ToolContext;
  private start: Vec3 | null = null;
  /** What click 1 snapped to, for the from marker. */
  private from: Inference | null = null;
  /** The moving geometry, left out of snapping while moving (not while copying). */
  private exclusion: SnapExclusion | null = null;
  private targets: Targets | null = null;
  private current: Inference | null = null;
  private copy = false;
  private readonly locks = new InferenceLocks();
  private readonly ctrl = new CtrlTap();
  private last: ToolPointerEvent | null = null;
  private press: { x: number; y: number } | null = null;
  private previous: { targets: Targets; offset: Vec3; copy: boolean } | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('move');
    this.reset();
  }

  deactivate(): void {
    this.ctx.inference.exclude(null);
    this.ctx.highlight();
  }

  cancel(): void {
    this.ctx.model.endPreview();
    this.reset();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    if (this.start) {
      this.update();
      return;
    }
    hoverTarget(this.ctx, e);
    this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0) return;
    this.last = e;
    if (this.start) {
      // Snap again at the click itself, in case no move event came first.
      this.update();
      if (this.current) this.commit(this.current.point.sub(this.start));
      return;
    }
    const targets = targetsAt(this.ctx, e);
    if (!targets) {
      this.ctx.setStatus('Nothing to move here. Select something, or click on an edge or face.');
      return;
    }
    const model = this.ctx.model;
    const locked = this.copy ? null : lockedTarget(model, model.active, targets);
    if (locked) {
      this.ctx.setStatus(`${locked} is locked. Unlock it in the Outliner to move it.`);
      return;
    }
    this.ctx.inference.exclude(null);
    this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
    this.targets = targets;
    this.start = this.current.point;
    this.from = this.current;
    // Built from the model before any preview, so ids and positions are the originals.
    this.exclusion = movingExclusion(model.active, targets);
    // Points tracked before the click may belong to the moving part.
    this.ctx.inference.clearReferences();
    this.press = { x: e.x, y: e.y };
    this.ctx.highlight();
    model.beginPreview();
    this.prompt();
  }

  pointerUp(e: ToolPointerEvent): void {
    const press = this.press;
    if (e.button !== 0 || !press || !this.start) return;
    this.press = null;
    if (Math.hypot(e.x - press.x, e.y - press.y) > DRAG_PX && this.current) this.commit(this.current.point.sub(this.start));
  }

  keyDown(e: KeyboardEvent): boolean {
    this.ctrl.keyDown(e);
    if (!this.locks.keyDown(e, this.current, this.start)) return false;
    this.update();
    return true;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (this.ctrl.keyUp(e)) {
      this.copy = !this.copy;
      this.prompt();
      this.update();
      return true;
    }
    if (!this.locks.keyUp(e)) return false;
    this.update();
    return true;
  }

  enterMeasurement(text: string): void {
    const unit = this.ctx.format.unit;
    if (this.start && this.current) {
      const input = parseMoveInput(text, unit);
      const dir = this.current.point.sub(this.start);
      if (input === null) this.ctx.setStatus(`Invalid distance or vector: "${text}"`);
      else if (input.kind === 'vector') this.commit(input.vector);
      else if (input.kind === 'point') this.commit(input.point.sub(this.start));
      else if (dir.length() <= TOL) this.ctx.setStatus('Move the cursor to choose a direction, then type the distance.');
      else this.commit(dir.normalize().scale(input.length));
      return;
    }
    // Right after a move or copy: change its distance, or turn a copy into an array.
    const prev = this.previous;
    if (!prev || this.ctx.model.undoName !== (prev.copy ? 'Copy' : 'Move')) {
      this.ctx.setStatus('Pick a point to move from first.');
      return;
    }
    const array = parseArray(text);
    if (array) {
      if (!prev.copy) {
        this.ctx.setStatus('Arrays work after a copy (hold Ctrl while moving).');
        return;
      }
      this.ctx.model.undo();
      this.ctx.model.transact('Copy', (m, model) => {
        for (let i = 1; i <= array.count; i++) {
          const k = array.mode === 'multiply' ? i : i / array.count;
          transformTargets(model, m, prev.targets, Transform.translation(prev.offset.scale(k)), true);
        }
      });
      return;
    }
    const input = parseMoveInput(text, unit);
    if (input === null || input.kind === 'point') {
      this.ctx.setStatus(input ? 'Type a distance or a vector to change the last move.' : `Invalid distance or vector: "${text}"`);
      return;
    }
    this.ctx.model.undo();
    this.run(prev.targets, input.kind === 'vector' ? input.vector : prev.offset.normalize().scale(input.length), prev.copy);
  }

  draw(o: Overlay): void {
    const cur = this.current;
    if (!cur) return;
    if (this.start) {
      const color = inferenceColor(cur);
      o.line(this.start, cur.point, { color: color ?? view.ink, width: color ? 2 : 1.5, dash: [5, 3] });
      // The from point stays marked where it was picked, with what it snapped to.
      o.marker(this.start, 'cross', FROM_COLOR);
      const s = o.project(this.start);
      if (s && (!this.last || Math.hypot(s.x - this.last.x, s.y - this.last.y) > 40)) o.tooltip(s.x, s.y, fromLabel(this.from));
    }
    drawInference(o, cur, this.last);
  }

  private update(): void {
    const e = this.last;
    const start = this.start;
    const targets = this.targets;
    if (!e || !start || !targets) return;
    // Infer against the model as it was, minus the moving geometry (a copy may snap
    // to its original), so the moving part never snaps to itself.
    this.ctx.model.showPreview();
    this.ctx.inference.exclude(this.copy ? null : this.exclusion);
    try {
      this.current = this.ctx.inference.infer({
        x: e.x,
        y: e.y,
        ray: this.ctx.viewport.ray(e.ndc),
        from: start,
        lock: this.locks.lock(start),
      });
    } finally {
      this.ctx.inference.exclude(null);
    }
    const offset = this.current.point.sub(start);
    const copy = this.copy;
    this.ctx.model.showPreview((m, model) => apply(model, m, targets, offset, copy));
    this.ctx.setMeasurement('Distance', formatLength(offset.length(), this.ctx.format));
  }

  private commit(offset: Vec3): void {
    const targets = this.targets;
    this.ctx.model.endPreview();
    if (targets && offset.length() > TOL) this.run(targets, offset, this.copy);
    this.reset();
  }

  private run(targets: Targets, offset: Vec3, copy: boolean): void {
    this.ctx.model.transact(copy ? 'Copy' : 'Move', (m, model) => apply(model, m, targets, offset, copy));
    this.previous = { targets, offset, copy };
    this.ctx.setMeasurement('Distance', formatLength(offset.length(), this.ctx.format));
  }

  private reset(): void {
    this.start = null;
    this.from = null;
    this.exclusion = null;
    this.targets = null;
    this.press = null;
    this.locks.reset();
    this.prompt();
  }

  private prompt(): void {
    if (!this.start) {
      this.ctx.setStatus(`Pick a point to ${this.copy ? 'copy' : 'move'} from. Ctrl toggles copy.`);
    } else {
      this.ctx.setStatus(
        `${fromLabel(this.from)}. Pick the point to move it to, or type a distance or x,y,z${this.copy ? ' (copying)' : ''}. Arrows lock an axis; Ctrl toggles copy; Esc cancels.`,
      );
    }
  }
}

const FROM_COLOR = '#e8590c';

function fromLabel(inf: Inference | null): string {
  return `From: ${inf?.tooltip || 'Point'}`;
}

function apply(model: Model, m: Mesh, targets: Targets, offset: Vec3, copy: boolean): void {
  transformTargets(model, m, targets, Transform.translation(offset), copy);
}
