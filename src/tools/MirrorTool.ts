import { Plane, TOL, Vec3 } from '../core/math';
import { itemsBounds, mirrorItems } from '../core/mirror';
import { AXIS_COLORS, AXIS_DIRS, type Axis, type Inference } from '../inference/InferenceEngine';
import { formatLength, parseLength } from '../units/length';
import type { Overlay } from '../viewport/Overlay';
import { drawInference } from './drawInference';
import { AXIS_NAMES, CtrlTap } from './locks';
import { hoverTarget, resolveTargets, targetsAt, type Targets } from './targets';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

const ARROW_AXES: Partial<Record<string, Axis>> = { ArrowRight: 'x', ArrowLeft: 'y', ArrowUp: 'z' };
const PLANE_COLOR = '#c026d3';

interface MirrorPlane {
  point: Vec3;
  normal: Vec3;
  /** What it is, for the status bar ("the face's plane", "the red axis plane"). */
  label: string;
  axis?: Axis;
}

/**
 * Mirror: reflects the selection (loose geometry, groups and components) in a
 * plane. Pick the plane by clicking a face (its plane), by an arrow key (→ ← ↑:
 * the plane through the origin square to the red, green or blue axis), or by
 * clicking three points. Makes a mirrored copy by default; a Ctrl tap toggles
 * mirroring in place. Typing a distance moves the plane along its normal before
 * mirroring (right after a mirror, it redoes the last one with that offset).
 */
export class MirrorTool implements Tool {
  readonly id = 'mirror';
  readonly name = 'Mirror';
  readonly shortcut = 'Shift+M';

  private ctx!: ToolContext;
  private targets: Targets | null = null;
  private copy = true;
  private axis: Axis | null = null;
  private points: Vec3[] = [];
  private current: Inference | null = null;
  private plane: MirrorPlane | null = null;
  private last: ToolPointerEvent | null = null;
  private readonly ctrl = new CtrlTap();
  private previous: { targets: Targets; plane: MirrorPlane; copy: boolean } | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.targets = null;
    this.reset();
  }

  deactivate(): void {
    this.ctx.model.endPreview();
    this.ctx.highlight();
  }

  cancel(): void {
    this.ctx.model.endPreview();
    if (this.points.length === 0 && this.axis === null) this.targets = null;
    this.reset();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    this.update();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0) return;
    this.last = e;
    const targets = this.currentTargets();
    if (!targets) {
      // Nothing selected: the first click picks what to mirror.
      const picked = targetsAt(this.ctx, e);
      if (!picked) {
        this.ctx.setStatus('Nothing to mirror here. Select something, or click an edge, face or group.');
        return;
      }
      const r = resolveTargets(this.ctx.model.active, picked);
      this.ctx.selection.set([...r.faces, ...r.edges, ...r.instances]);
      this.targets = picked;
      this.ctx.highlight();
      this.prompt();
      return;
    }
    this.update();
    const cur = this.current;
    if (this.plane && this.points.length === 0 && !(e.altKey && cur && cur.kind === 'on-face')) {
      this.commit(this.plane, 0);
      return;
    }
    if (!cur) return;
    // Three points.
    this.points.push(cur.point);
    if (this.points.length === 3) {
      const plane = this.plane;
      this.points = [];
      if (plane) this.commit(plane, 0);
      else this.ctx.setStatus('Those three points are in a line. Pick three points that span a plane.');
      return;
    }
    this.prompt();
    this.update();
  }

  keyDown(e: KeyboardEvent): boolean {
    this.ctrl.keyDown(e);
    const axis = ARROW_AXES[e.key];
    if (axis) {
      this.axis = this.axis === axis ? null : axis;
      this.points = [];
      this.update();
      this.prompt();
      return true;
    }
    if (e.key === 'ArrowDown' && this.axis) {
      this.axis = null;
      this.update();
      this.prompt();
      return true;
    }
    return false;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (!this.ctrl.keyUp(e)) return false;
    this.copy = !this.copy;
    this.prompt();
    this.update();
    return true;
  }

  enterMeasurement(text: string): void {
    const offset = parseLength(text, this.ctx.format.unit);
    if (offset === null) {
      this.ctx.setStatus(`Invalid distance: "${text}"`);
      return;
    }
    if (this.plane && this.points.length === 0 && this.currentTargets()) {
      this.commit(this.plane, offset);
      return;
    }
    // Right after a mirror: redo it with the plane moved by the offset.
    const prev = this.previous;
    if (prev && this.ctx.model.undoName === (prev.copy ? 'Mirror Copy' : 'Mirror')) {
      this.ctx.model.undo();
      this.run(prev.targets, prev.plane, offset, prev.copy);
      return;
    }
    this.ctx.setStatus('Pick a mirror plane first (hover a face or press an arrow key), then type its offset.');
  }

  draw(o: Overlay): void {
    const cur = this.current;
    for (let i = 0; i < this.points.length; i++) {
      o.marker(this.points[i]!, 'circle', PLANE_COLOR);
      const next = this.points[i + 1] ?? cur?.point;
      if (next) o.line(this.points[i]!, next, { color: PLANE_COLOR, width: 1.5, dash: [4, 3] });
    }
    if (this.plane) this.drawPlane(o, this.plane);
    if (cur && (this.points.length > 0 || !this.plane || this.plane.axis === undefined)) drawInference(o, cur, this.last);
  }

  private currentTargets(): Targets | null {
    if (this.targets) return this.targets;
    const s = this.ctx.selection;
    if (s.isEmpty) return null;
    return { faceIds: s.faces.map((f) => f.id), edgeIds: s.edges.map((e) => e.id), instanceIds: s.instances.map((i) => i.id) };
  }

  /** A square outline of the plane around where the selection's centre projects onto it. */
  private drawPlane(o: Overlay, plane: MirrorPlane): void {
    const targets = this.currentTargets();
    const b = targets ? itemsBounds(this.ctx.model, resolveTargets(this.ctx.model.active, targets)) : null;
    const center = b ? b.min.lerp(b.max, 0.5) : plane.point;
    const size = b ? Math.max(b.max.sub(b.min).length() * 0.75, 1) : 10;
    const n = plane.normal.normalize();
    const c = center.addScaled(n, -center.sub(plane.point).dot(n));
    const u = (Math.abs(n.z) < 0.9 ? Vec3.Z : Vec3.X).cross(n).normalize();
    const w = n.cross(u);
    const corners = [u.add(w), u.sub(w), u.negate().sub(w), u.negate().add(w)].map((d) => c.addScaled(d, size));
    const color = plane.axis ? AXIS_COLORS[plane.axis] : PLANE_COLOR;
    o.polyline(corners, { color, width: 2, dash: [6, 4] }, true);
  }

  private update(): void {
    const e = this.last;
    if (!e) return;
    const targets = this.currentTargets();
    if (!targets) {
      this.plane = null;
      hoverTarget(this.ctx, e);
      this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
      return;
    }
    // Infer against the model as it was, so the preview doesn't snap to itself.
    if (!this.ctx.model.previewing) this.ctx.model.beginPreview();
    this.ctx.model.showPreview();
    const from = this.points[this.points.length - 1];
    this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc), from });
    this.plane = this.candidatePlane(this.current);
    const plane = this.plane;
    if (plane) {
      const copy = this.copy;
      this.ctx.model.showPreview((m, model) => mirrorItems(model, m, resolveTargets(m, targets), plane.point, plane.normal, copy));
    }
    this.ctx.setMeasurement('Offset', plane ? formatLength(0, this.ctx.format) : '');
  }

  private candidatePlane(cur: Inference): MirrorPlane | null {
    if (this.points.length === 2) {
      const p = Plane.fromPoints(this.points[0]!, this.points[1]!, cur.point);
      return p ? { point: this.points[0]!, normal: p.normal, label: 'the plane through the three points' } : null;
    }
    if (this.points.length > 0) return null;
    if (this.axis) {
      return { point: Vec3.ZERO, normal: AXIS_DIRS[this.axis], label: `the ${AXIS_NAMES[this.axis].toLowerCase()} axis plane`, axis: this.axis };
    }
    if (cur.kind === 'on-face' && cur.face) return { point: cur.face.plane.projectPoint(cur.point), normal: cur.face.normal, label: "the face's plane" };
    return null;
  }

  private commit(plane: MirrorPlane, offset: number): void {
    const targets = this.currentTargets();
    this.ctx.model.endPreview();
    if (!targets) return;
    this.run(targets, plane, offset, this.copy);
    this.points = [];
    this.axis = null;
    this.prompt();
  }

  private run(targets: Targets, plane: MirrorPlane, offset: number, copy: boolean): void {
    const n = plane.normal.normalize();
    const point = plane.point.addScaled(n, offset);
    this.ctx.model.transact(copy ? 'Mirror Copy' : 'Mirror', (m, model) => mirrorItems(model, m, resolveTargets(m, targets), point, n, copy));
    this.previous = { targets, plane, copy };
    this.ctx.setMeasurement('Offset', Math.abs(offset) > TOL ? formatLength(offset, this.ctx.format) : '');
    this.ctx.setStatus(`Mirrored ${copy ? 'a copy ' : ''}in ${plane.label}${Math.abs(offset) > TOL ? `, moved ${formatLength(offset, this.ctx.format)}` : ''}. Type a distance to move the plane.`);
  }

  private reset(): void {
    this.points = [];
    this.axis = null;
    this.plane = null;
    this.prompt();
    this.ctx.setMeasurement('Offset', '');
  }

  private prompt(): void {
    const mode = this.copy ? 'copy' : 'in place';
    if (!this.currentTargets()) {
      this.ctx.setStatus('Mirror: click what to mirror (or select it first).');
    } else if (this.points.length > 0) {
      this.ctx.setStatus(`Mirror plane: pick point ${this.points.length + 1} of 3.`);
    } else if (this.axis) {
      this.ctx.setStatus(`Click to mirror (${mode}) in the ${AXIS_NAMES[this.axis].toLowerCase()} axis plane, or type an offset. ↓ clears.`);
    } else {
      this.ctx.setStatus(`Click a face to mirror (${mode}) in its plane, → ← ↑ for an axis plane, or click 3 points. Ctrl: copy / in place.`);
    }
  }
}
