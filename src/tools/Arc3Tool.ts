import * as THREE from 'three';
import { arcAround, arcPoints, arcThroughPoints, centerForRadius, drawCurve, tangentCircleCenter, type Arc } from '../core/curves';
import { Plane, TOL, Vec3 } from '../core/math';
import { drawSegments } from '../core/ops';
import { inferenceColor, AXIS_DIRS, type Axis, type Inference } from '../inference/InferenceEngine';
import { formatLength, parseLength } from '../units/length';
import type { Overlay } from '../viewport/Overlay';
import { drawInference } from './drawInference';
import { InferenceLocks } from './locks';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';
import { view } from '../viewport/viewTheme';

const ARROW_AXES: Partial<Record<string, Axis>> = { ArrowRight: 'x', ArrowLeft: 'y', ArrowUp: 'z' };
const SIDES = /^\s*(\d+)\s*s\s*$/i;
const RADIUS = /^(.*?)\s*r\s*$/i;
/** Snapped inferences are projected onto the arc's plane; others use the cursor ray. */
const SNAPS = new Set(['endpoint', 'midpoint', 'center', 'intersection', 'guide-point', 'on-guide', 'origin', 'on-edge', 'on-axis']);
/** Pie angles snap to multiples of this (radians) when within ANGLE_SNAP of one. */
const ANGLE_STEP = Math.PI / 12;
const ANGLE_SNAP = (2 * Math.PI) / 180;
/** Pixels within which the 3-point arc's end snaps onto the tangent circle. */
const TANGENT_PX = 8;

/** The point the cursor means on `plane`: a snapped point projected onto it, else where the ray meets it. */
function onPlane(inf: Inference, plane: Plane, ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number } }): Vec3 {
  if (SNAPS.has(inf.kind)) return plane.projectPoint(inf.point);
  const t = plane.intersectRay(ray.origin, ray.direction);
  return t !== null ? Vec3.from(ray.origin).addScaled(ray.direction, t) : plane.projectPoint(inf.point);
}

/** `pick` made perpendicular to `dir` (falling back to `fallback`), normalized. */
function perpendicular(pick: Vec3, dir: Vec3, fallback: Vec3): Vec3 {
  const d = dir.normalize();
  let n = pick.sub(d.scale(pick.dot(d)));
  if (n.length() < 1e-6) n = fallback.sub(d.scale(fallback.dot(d)));
  return n.normalize();
}

/**
 * 3-Point Arc: click the start, a point the arc passes through, then the end.
 * The arc lies on the face it starts on, else upright (arrow keys pick the axis
 * it bends around). Type "25r" while placing the end to fix the radius, "12s"
 * for the number of segments. Its centre is remembered ("Center" inference).
 * Started at the free end of an edge or arc, the end snaps onto the circle that
 * leaves the start tangent to it ("Tangent to Edge").
 */
export class Arc3Tool implements Tool {
  readonly id = 'arc3';
  readonly name = 'Arc 3pt';
  readonly shortcut = 'Shift+A';

  private ctx!: ToolContext;
  private segments = 12;
  private start: Inference | null = null;
  private mid: Vec3 | null = null;
  private radius: number | null = null;
  private arc: Arc | null = null;
  private tangent = false;
  private lockedAxis: Axis | null = null;
  private current: Inference | null = null;
  private readonly locks = new InferenceLocks();
  private last: ToolPointerEvent | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.reset();
  }

  cancel(): void {
    this.reset();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    this.update();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0) return;
    this.last = e;
    this.update();
    const cur = this.current;
    if (!cur) return;
    if (!this.start) {
      this.start = cur;
      this.ctx.setStatus('Select a point on the arc.');
    } else if (!this.mid) {
      if (cur.point.distanceTo(this.start.point) <= TOL) return;
      this.mid = cur.point;
      this.locks.reset();
      this.ctx.setStatus('Select the end point. Type a radius like "25r"; arrows pick the axis it bends around.');
    } else {
      this.commit();
      return;
    }
    this.update();
  }

  keyDown(e: KeyboardEvent): boolean {
    const axis = ARROW_AXES[e.key];
    if (axis && this.mid) {
      this.lockedAxis = this.lockedAxis === axis ? null : axis;
      this.update();
      return true;
    }
    if (this.start && !this.mid && this.locks.keyDown(e, this.current, this.start.point)) {
      this.update();
      return true;
    }
    return false;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (!this.locks.keyUp(e)) return false;
    this.update();
    return true;
  }

  enterMeasurement(text: string): void {
    const unit = this.ctx.format.unit;
    const sides = SIDES.exec(text) ?? (!this.start ? /^\s*(\d+)\s*$/.exec(text) : null);
    if (sides) {
      this.segments = Math.max(2, Math.min(999, Number(sides[1])));
      this.ctx.setMeasurement('Segments', String(this.segments));
      this.update();
      return;
    }
    const start = this.start;
    if (!start) {
      this.ctx.setStatus('Type a number of segments, or click to start the arc.');
      return;
    }
    if (!this.mid) {
      const length = parseLength(text, unit);
      const dir = this.current ? this.current.point.sub(start.point) : Vec3.ZERO;
      if (length === null || length <= TOL || dir.length() <= TOL) {
        this.ctx.setStatus('Move toward the second point, then type its distance.');
        return;
      }
      this.mid = start.point.addScaled(dir.normalize(), length);
      this.update();
      return;
    }
    const r = parseLength(RADIUS.exec(text)?.[1] ?? text, unit);
    const half = this.mid.distanceTo(start.point) / 2;
    if (r === null || r < half - TOL) {
      this.ctx.setStatus(`The radius must be at least ${formatLength(half, this.ctx.format)} (half the distance to the second point).`);
      return;
    }
    this.radius = r;
    this.ctx.setStatus(`Radius fixed at ${formatLength(r, this.ctx.format)}. Select the end point.`);
    this.update();
  }

  draw(o: Overlay): void {
    const cur = this.current;
    if (this.arc) o.polyline(arcPoints(this.arc, this.segments), { color: view.ink, width: 1.5 });
    else if (this.start && cur) o.line(this.start.point, this.mid ?? cur.point, { color: (!this.mid && inferenceColor(cur)) || view.ink, width: 1.5, dash: this.mid ? [4, 3] : undefined });
    if (this.mid) o.marker(this.mid, 'circle', view.ink);
    if (cur) drawInference(o, this.tangent ? { ...cur, kind: 'free', tooltip: 'Tangent to Edge', ref: undefined, refTooltip: undefined } : cur, this.last);
    if (this.arc && this.tangent) o.marker(this.arc.start, 'circle', '#18b8d2');
  }

  /** Normal of the arc's plane: a locked axis, the start face, or upright. */
  private planeNormal(): Vec3 {
    const pick = this.lockedAxis ? AXIS_DIRS[this.lockedAxis] : (this.start!.face?.normal ?? Vec3.Z);
    return perpendicular(pick, this.mid!.sub(this.start!.point), this.ctx.facing());
  }

  private update(): void {
    const e = this.last;
    if (!e) return;
    const ray = this.ctx.viewport.ray(e.ndc);
    const start = this.start;
    this.arc = null;
    this.tangent = false;
    if (!start) {
      this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray });
      return;
    }
    if (!this.mid) {
      this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray, from: start.point, lock: this.locks.lock(start.point), plane: start.face?.plane });
      this.ctx.setMeasurement('Length', formatLength(start.point.distanceTo(this.current.point), this.ctx.format));
      return;
    }
    const a = start.point;
    const m = this.mid;
    const n = this.planeNormal();
    const plane = Plane.fromPointNormal(a, n);
    const inf = this.ctx.inference.infer({ x: e.x, y: e.y, ray, plane, from: m });
    this.current = inf;
    let end = onPlane(inf, plane, ray);
    if (this.radius !== null) {
      // Fixed radius: the circle through a and m on the cursor's side; the end follows the cursor around it.
      const free = arcThroughPoints(a, m, end);
      const c = centerForRadius(a, m, this.radius, n, free?.center ?? end);
      if (c) {
        const d = end.sub(c);
        if (d.length() > TOL) end = c.addScaled(d.normalize(), this.radius);
      }
    } else {
      const snapped = this.tangentEnd(a, m, end, n);
      if (snapped) {
        end = snapped;
        this.tangent = true;
      }
    }
    this.arc = arcThroughPoints(a, m, end);
    if (this.arc) this.ctx.setMeasurement('Radius', formatLength(this.arc.radius, this.ctx.format));
  }

  /**
   * When the start is the free end of an edge or arc heading in the arc's plane:
   * the point on the circle through the start and `m` that leaves the start along
   * it, if `end` is within a few pixels of that circle (else null).
   */
  private tangentEnd(a: Vec3, m: Vec3, end: Vec3, n: Vec3): Vec3 | null {
    if (this.start?.kind !== 'endpoint') return null;
    const t = this.ctx.inference.endTangent(a);
    if (!t || Math.abs(t.dir.dot(n)) > 1e-6) return null;
    const c = tangentCircleCenter(a, t.dir, m, n);
    if (!c) return null;
    const d = end.sub(c);
    if (d.length() <= TOL) return null;
    const q = c.addScaled(d.normalize(), a.distanceTo(c));
    // It must run on out of the edge, not double back along it.
    const arc = arcThroughPoints(a, m, q);
    if (!arc || arc.axis.cross(a.sub(arc.center)).normalize().dot(t.dir) < 0.99) return null;
    const pxPerMm = 1 / this.ctx.camera.worldPerPixel(this.ctx.camera.depthOf(new THREE.Vector3(q.x, q.y, q.z)));
    return q.distanceTo(end) * pxPerMm < TANGENT_PX ? q : null;
  }

  private commit(): void {
    const arc = this.arc;
    if (!arc) {
      this.ctx.setStatus('The three points are in a line. Pick an end point off the line.');
      return;
    }
    const pts = arcPoints(arc, this.segments);
    const facing = this.ctx.facing();
    this.ctx.model.transact('Arc', (m) => drawCurve(m, pts, false, { kind: 'arc', center: arc.center, normal: arc.axis, radius: arc.radius }, { facing }));
    this.reset();
  }

  private reset(): void {
    this.start = null;
    this.mid = null;
    this.arc = null;
    this.radius = null;
    this.lockedAxis = null;
    this.locks.reset();
    this.ctx.setStatus(`Select the start point. Type a number to set segments (${this.segments}).`);
    this.ctx.setMeasurement('Segments', String(this.segments));
    this.update();
  }
}

/**
 * Pie: click the centre, click the start of the arc (sets the radius), then swing
 * to the end and click: draws the arc and both radii, which close into a face.
 * Angles snap to 15°; type the radius while placing the start, the angle in
 * degrees while swinging, "12s" for segments. Arrow keys stand it on an axis.
 */
export class PieTool implements Tool {
  readonly id = 'pie';
  readonly name = 'Pie';

  private ctx!: ToolContext;
  private segments = 12;
  private center: Inference | null = null;
  private start: Vec3 | null = null;
  private sweep = 0;
  private lockedAxis: Axis | null = null;
  private current: Inference | null = null;
  private last: ToolPointerEvent | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.reset();
  }

  cancel(): void {
    this.reset();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    this.update();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0) return;
    this.last = e;
    this.update();
    const cur = this.current;
    if (!cur) return;
    if (!this.center) {
      this.center = cur;
      this.ctx.setStatus('Select the start of the arc, or type the radius. Arrows stand it on an axis.');
    } else if (!this.start) {
      const p = onPlane(cur, this.plane(), this.ctx.viewport.ray(e.ndc));
      if (p.distanceTo(this.center.point) <= TOL) return;
      this.start = p;
      this.ctx.setStatus('Swing to the end of the arc and click, or type the angle in degrees.');
    } else {
      this.commit(this.sweep);
      return;
    }
    this.update();
  }

  keyDown(e: KeyboardEvent): boolean {
    const axis = ARROW_AXES[e.key];
    if (axis && this.center && !this.start) {
      this.lockedAxis = this.lockedAxis === axis ? null : axis;
      this.update();
      return true;
    }
    return false;
  }

  enterMeasurement(text: string): void {
    const sides = SIDES.exec(text) ?? (!this.center ? /^\s*(\d+)\s*$/.exec(text) : null);
    if (sides) {
      this.segments = Math.max(2, Math.min(999, Number(sides[1])));
      this.ctx.setMeasurement('Segments', String(this.segments));
      return;
    }
    const center = this.center;
    if (!center) {
      this.ctx.setStatus('Type a number of segments, or click to place the centre.');
      return;
    }
    if (!this.start) {
      const r = parseLength(text, this.ctx.format.unit);
      const cur = this.current && this.plane().projectPoint(this.current.point);
      const dir = cur ? cur.sub(center.point) : Vec3.ZERO;
      if (r === null || r <= TOL || dir.length() <= TOL) {
        this.ctx.setStatus('Move toward the start of the arc, then type the radius.');
        return;
      }
      this.start = center.point.addScaled(dir.normalize(), r);
      this.update();
      return;
    }
    const deg = Number(text.replace(/°/, '').trim());
    if (!Number.isFinite(deg) || Math.abs(deg) < 0.01 || Math.abs(deg) >= 360) {
      this.ctx.setStatus('Type an angle between 0 and 360 degrees.');
      return;
    }
    this.commit(Math.sign(this.sweep || 1) * (Math.abs(deg) * Math.PI) / 180);
  }

  draw(o: Overlay): void {
    const c = this.center?.point;
    const cur = this.current;
    if (c && this.start) {
      const arc = this.arcFor(this.sweep);
      if (arc) o.polyline([c, ...arcPoints(arc, this.segments), c], { color: view.ink, width: 1.5 });
      else o.line(c, this.start, { color: view.ink, width: 1.5 });
    } else if (c && cur) {
      o.line(c, this.plane().projectPoint(cur.point), { color: view.ink, width: 1.5, dash: [4, 3] });
    }
    if (cur) drawInference(o, cur, this.last);
  }

  private plane(): Plane {
    const c = this.center!;
    const n = this.lockedAxis ? AXIS_DIRS[this.lockedAxis] : (c.face?.normal ?? this.ctx.inference.defaultPlane(c.point).normal);
    return Plane.fromPointNormal(c.point, n);
  }

  private arcFor(sweep: number): Arc | null {
    if (!this.center || !this.start || Math.abs(sweep) < 1e-6) return null;
    const n = this.plane().normal;
    return sweep > 0 ? arcAround(this.center.point, this.start, n, sweep) : arcAround(this.center.point, this.start, n.negate(), -sweep);
  }

  private update(): void {
    const e = this.last;
    if (!e) return;
    const ray = this.ctx.viewport.ray(e.ndc);
    if (!this.center) {
      this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray });
      return;
    }
    const plane = this.plane();
    this.current = this.ctx.inference.infer({ x: e.x, y: e.y, ray, plane, from: this.center.point });
    const p = onPlane(this.current, plane, ray);
    const c = this.center.point;
    if (!this.start) {
      this.ctx.setMeasurement('Radius', formatLength(p.distanceTo(c), this.ctx.format));
      return;
    }
    const ra = this.start.sub(c);
    const rp = p.sub(c);
    if (rp.length() <= TOL) return;
    let t = Math.atan2(plane.normal.dot(ra.cross(rp)), ra.dot(rp));
    // Keep swinging the same way past 180°.
    if (this.sweep > Math.PI / 2 && t < 0) t += Math.PI * 2;
    if (this.sweep < -Math.PI / 2 && t > 0) t -= Math.PI * 2;
    const snapped = Math.round(t / ANGLE_STEP) * ANGLE_STEP;
    if (Math.abs(t - snapped) < ANGLE_SNAP) t = snapped;
    this.sweep = t;
    this.ctx.setMeasurement('Angle', `${((Math.abs(t) * 180) / Math.PI).toFixed(1)}°`);
  }

  private commit(sweep: number): void {
    const arc = this.arcFor(sweep);
    const c = this.center?.point;
    if (!arc || !c || Math.abs(sweep) >= Math.PI * 2 - 1e-6) {
      this.ctx.setStatus('Swing away from the start to give the pie an angle.');
      return;
    }
    const pts = arcPoints(arc, this.segments);
    const facing = this.ctx.facing();
    this.ctx.model.transact('Pie', (m) => {
      drawCurve(m, pts, false, { kind: 'arc', center: arc.center, normal: arc.axis, radius: arc.radius }, { facing });
      drawSegments(m, [[c, arc.start], [arc.end, c]], { facing });
    });
    this.reset();
  }

  private reset(): void {
    this.center = null;
    this.start = null;
    this.sweep = 0;
    this.lockedAxis = null;
    this.ctx.setStatus(`Pie: select the centre. Type a number to set segments (${this.segments}).`);
    this.ctx.setMeasurement('Segments', String(this.segments));
    this.update();
  }
}
