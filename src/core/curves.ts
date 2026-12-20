import { Plane, PlaneProjector, signedArea2D, TOL, type Vec2, Vec3, type XYZ } from './math';
import type { CurveInfo, Edge, Face, Mesh, Vertex } from './Mesh';
import { drawPolyline, drawSegments, edgesOnSegments, type DrawOptions, type DrawResult } from './ops';
import { rotation } from './transform';

// Circles, polygons and arcs (as SketchUp makes them: chains of straight edges that
// share a curve id), and Offset.

/**
 * Vertices of a regular polygon / circle approximation around `center` in the
 * plane with `normal`. The first vertex points along `start` (default: the
 * plane's first in-plane axis, i.e. red for flat circles).
 */
export function circlePoints(center: Vec3, normal: Vec3, radius: number, segments: number, start?: Vec3): Vec3[] {
  const n = normal.normalize();
  let u = start ? start.sub(n.scale(start.dot(n))) : Plane.fromPointNormal(center, n).basis().u;
  if (u.length() < 1e-9) u = Plane.fromPointNormal(center, n).basis().u;
  u = u.normalize();
  const v = n.cross(u);
  const pts: Vec3[] = [];
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    pts.push(center.addScaled(u, Math.cos(t) * radius).addScaled(v, Math.sin(t) * radius));
  }
  return pts;
}

export interface Arc {
  center: Vec3;
  radius: number;
  /** Rotation axis: points go from start around this axis by `sweep` radians. */
  axis: Vec3;
  sweep: number;
  start: Vec3;
  end: Vec3;
}

/**
 * The arc from a to b bulging `bulge` (the sagitta) to one side, in the plane with
 * `normal`. Positive bulge is toward normal × (b − a). Null if the bulge is ~0.
 */
export function arcFromBulge(a: Vec3, b: Vec3, bulge: number, normal: Vec3): Arc | null {
  const chord = b.sub(a);
  const c = chord.length();
  if (c <= TOL || Math.abs(bulge) <= TOL) return null;
  const n = normal.sub(chord.scale(normal.dot(chord) / (c * c))).normalize();
  const side = n.cross(chord.scale(1 / c));
  const r = (c * c) / 4 / (2 * Math.abs(bulge)) + Math.abs(bulge) / 2;
  const mid = a.lerp(b, 0.5);
  const center = mid.addScaled(side, bulge - Math.sign(bulge) * r);
  const apex = mid.addScaled(side, bulge);
  const minor = 2 * Math.asin(Math.min(1, c / (2 * r)));
  const sweep = Math.abs(bulge) > r ? Math.PI * 2 - minor : minor;
  // Pick the rotation direction that passes through the apex.
  const halfway = rotation(center, n, sweep / 2)(a);
  const axis = halfway.distanceTo(apex) < halfway.distanceTo(rotation(center, n.negate(), sweep / 2)(a)) ? n : n.negate();
  return { center, radius: r, axis, sweep, start: a, end: b };
}

/** The arc around `center` from `start` turning `sweep` radians about `axis`. */
export function arcAround(center: Vec3, start: Vec3, axis: Vec3, sweep: number): Arc {
  return { center, radius: start.distanceTo(center), axis: axis.normalize(), sweep, start, end: rotation(center, axis, sweep)(start) };
}

/**
 * The arc from a through m to b (a 3-point arc): the circle through the three
 * points, swept from a past m to b. Null if the points are (nearly) in a line.
 */
export function arcThroughPoints(a: Vec3, m: Vec3, b: Vec3): Arc | null {
  const u = m.sub(a);
  const v = b.sub(a);
  const w = u.cross(v);
  const w2 = w.lengthSq();
  if (w2 <= TOL * TOL * Math.max(1, u.lengthSq(), v.lengthSq()) || u.length() <= TOL || v.length() <= TOL || b.distanceTo(m) <= TOL) return null;
  // Circumcentre of the triangle a, m, b.
  const center = a.add(
    v
      .scale(u.lengthSq())
      .cross(w)
      .add(w.cross(u).scale(v.lengthSq()))
      .scale(1 / (2 * w2)),
  );
  const normal = w.normalize(); // a → m → b turns counter-clockwise about this
  const angle = (p: Vec3) => {
    const ra = a.sub(center);
    const rp = p.sub(center);
    let t = Math.atan2(normal.dot(ra.cross(rp)), ra.dot(rp));
    if (t < 0) t += Math.PI * 2;
    return t;
  };
  return { center, radius: a.distanceTo(center), axis: normal, sweep: angle(b), start: a, end: b };
}

/**
 * Centre of the circle of radius `r` through a and b in the plane with `normal`,
 * on the side of the chord nearest `near`. Null if r is under half the chord.
 */
export function centerForRadius(a: Vec3, b: Vec3, r: number, normal: Vec3, near: Vec3): Vec3 | null {
  const chord = b.sub(a);
  const half = chord.length() / 2;
  if (half <= TOL || r < half - TOL) return null;
  const side = normal.normalize().cross(chord.normalize());
  const h = Math.sqrt(Math.max(0, r * r - half * half));
  const mid = a.lerp(b, 0.5);
  const c1 = mid.addScaled(side, h);
  const c2 = mid.addScaled(side, -h);
  return c1.distanceTo(near) <= c2.distanceTo(near) ? c1 : c2;
}

/**
 * The bulge (for arcFromBulge) of the arc from a to b that leaves a along the unit
 * direction t, in the plane with `normal`: tangent to the edge it continues. Null if
 * t isn't in the plane or points straight at b (or straight back).
 */
export function tangentBulge(a: Vec3, b: Vec3, t: Vec3, normal: Vec3): number | null {
  const n = normal.normalize();
  if (Math.abs(t.dot(n)) > 1e-6) return null;
  const c = b.sub(a);
  const len = c.length();
  if (len <= TOL) return null;
  const u = c.scale(1 / len);
  // The tangent-chord angle is half the arc's sweep, so sagitta / half chord = tan(θ / 2).
  const theta = Math.acos(Math.max(-1, Math.min(1, t.dot(u))));
  if (theta < 1e-6 || theta > Math.PI - 1e-3) return null;
  return Math.sign(t.dot(n.cross(u))) * (len / 2) * Math.tan(theta / 2);
}

/** A chain of edges turning by more than this at a vertex isn't read as a curve (a 10-sided circle turns 36°). */
const MAX_CURVE_TURN = (36 * Math.PI) / 180;
/** ...nor one turning by less (it's straight). */
const MIN_CURVE_TURN = 1e-3;
/** Neighbouring turns of a curve chain agree within this ratio. */
const TURN_RATIO = 1.5;

const isVisible = (e: Edge) => !e.soft && !e.hidden;

/** Turn angle at `w` going prev → w → next. */
function turnAngle(prev: Vec3, w: Vec3, next: Vec3): number {
  const a = w.sub(prev).normalize();
  const b = next.sub(w).normalize();
  return Math.acos(Math.max(-1, Math.min(1, a.dot(b))));
}

/** The visible edge at `w` that carries on most gently from `prev` → w, if it turns like a curve facet. */
function nextInChain(w: Vertex, prev: Vertex): { v: Vertex; angle: number } | null {
  let best: { v: Vertex; angle: number } | null = null;
  for (const e of w.edges) {
    if (!isVisible(e)) continue;
    const x = e.other(w);
    if (x === prev) continue;
    const angle = turnAngle(prev.pos, w.pos, x.pos);
    if (!best || angle < best.angle) best = { v: x, angle };
  }
  return best && best.angle > MIN_CURVE_TURN && best.angle <= MAX_CURVE_TURN ? best : null;
}

/**
 * Tangent at `v` of a curve with no known centre (imported facets, a curve distorted
 * by a non-uniform scale) that ends at `v` through its neighbour `w`: the chain
 * v → w → x → y must turn gently and evenly, one way, in one plane (so a polygon or
 * a kink isn't taken for a curve), and must not carry on through `v` the same way.
 * The circle through v, w, x gives the tangent (exact for points on a circle).
 */
function fittedTangent(v: Vertex, w: Vertex): Vec3 | null {
  const x = nextInChain(w, v);
  const y = x && nextInChain(x.v, w);
  if (!x || !y) return null;
  const n1 = w.pos.sub(v.pos).cross(x.v.pos.sub(w.pos)).normalize();
  const n2 = x.v.pos.sub(w.pos).cross(y.v.pos.sub(x.v.pos)).normalize();
  if (n1.dot(n2) < 0.999) return null;
  if (Math.max(x.angle, y.angle) > TURN_RATIO * Math.min(x.angle, y.angle)) return null;
  const through = nextInChain(v, w);
  if (through) {
    const n0 = v.pos.sub(through.v.pos).cross(w.pos.sub(v.pos)).normalize(); // turning sense of through → v → w
    if (n0.dot(n1) > 0.999 && Math.max(through.angle, x.angle) <= TURN_RATIO * Math.min(through.angle, x.angle)) return null;
  }
  const arc = arcThroughPoints(v.pos, w.pos, x.v.pos);
  if (!arc) return null;
  const t = arc.axis.cross(v.pos.sub(arc.center)).normalize(); // heading from v toward w along the circle
  return t.negate();
}

/**
 * Directions a curve heads on out of `v` where it ends there, for tangent
 * inference: one per curve ending at `v` (an arc meeting a straight edge, or the
 * free end of an arc). An arc or circle with a stored centre gives its exact
 * tangent; other chains of short, evenly turning edges (imported or distorted
 * curves) give the tangent of the circle through their last three points.
 */
export function curveTangents(mesh: Mesh, v: Vertex): Vec3[] {
  const out: Vec3[] = [];
  for (const e of v.edges) {
    if (!isVisible(e)) continue;
    const w = e.other(v);
    const away = v.pos.sub(w.pos);
    let t: Vec3 | null = null;
    const info = e.curve ? mesh.curves.get(e.curve) : undefined;
    if (info?.center && info.normal) {
      // Only where the curve ends at v (not through it, as on a closed circle).
      let curveEdges = 0;
      for (const x of v.edges) if (x.curve === e.curve) curveEdges++;
      const r = v.pos.sub(info.center);
      const c = info.normal.cross(r);
      if (curveEdges === 1 && Math.abs(r.dot(info.normal)) <= TOL && c.length() > 1e-9) t = c.normalize();
    } else {
      t = fittedTangent(v, w);
    }
    if (!t) continue;
    if (t.dot(away) < 0) t = t.negate();
    if (!out.some((o) => o.dot(t!) > 1 - 1e-9)) out.push(t);
  }
  return out;
}

/**
 * The direction geometry heads on out of its free end `v` (the end of exactly one
 * visible edge), for tangent arcs: a curve's tangent there (`curved`, see
 * curveTangents), otherwise the edge's own direction. Null if `v` isn't a free end.
 */
export function endTangent(mesh: Mesh, v: Vertex): { dir: Vec3; curved: boolean } | null {
  const edges = [...v.edges].filter(isVisible);
  if (edges.length !== 1) return null;
  const out = v.pos.sub(edges[0]!.other(v).pos);
  if (out.length() <= TOL) return null;
  const t = curveTangents(mesh, v)[0];
  return t ? { dir: t, curved: true } : { dir: out.normalize(), curved: false };
}

/**
 * Centre of the circle through `a` with tangent `t` there that also passes through
 * `m`, in the plane with `normal`. Null if m lies on the tangent line (no circle).
 */
export function tangentCircleCenter(a: Vec3, t: Vec3, m: Vec3, normal: Vec3): Vec3 | null {
  const n = normal.normalize();
  const u = n.cross(t);
  if (u.length() < 1e-9) return null;
  const un = u.normalize();
  let d = m.sub(a);
  d = d.sub(n.scale(d.dot(n)));
  const k = un.dot(d);
  if (Math.abs(k) <= 1e-9 * Math.max(1, d.length())) return null;
  // |a + s·u − m| = |s|  ⇒  s = |d|² / (2 u·d)
  return a.addScaled(un, d.lengthSq() / (2 * k));
}

/** segments + 1 points along an arc, ending exactly on its end point. */
export function arcPoints(arc: Arc, segments: number): Vec3[] {
  const rot = (t: number) => rotation(arc.center, arc.axis, t)(arc.start);
  const pts = [arc.start];
  for (let i = 1; i < segments; i++) pts.push(rot((arc.sweep * i) / segments));
  pts.push(arc.end);
  return pts;
}

/** Draws a chain of edges as one curve (selects and erases together). */
export function drawCurve(mesh: Mesh, points: readonly XYZ[], closed: boolean, info: CurveInfo, opts: DrawOptions = {}): DrawResult & { curve: number } {
  const result = drawPolyline(mesh, points, closed, opts);
  const curve = mesh.addCurve(info);
  for (const e of result.edges) e.curve = curve;
  return { ...result, curve };
}

// ---- Offset --------------------------------------------------------------------

/**
 * Offsets a 2D loop by d to its left (into the face for SketchUp-ordered loops:
 * outer loops shrink and holes grow for d > 0). Corners are mitred. Returns null
 * if the offset is too large (an edge would vanish or flip).
 */
export function offsetLoop2D(pts: readonly Vec2[], d: number): Vec2[] | null {
  const n = pts.length;
  const normals: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % n]!;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    if (len === 0) return null;
    normals.push({ x: -(q.y - p.y) / len, y: (q.x - p.x) / len });
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const n1 = normals[(i - 1 + n) % n]!;
    const n2 = normals[i]!;
    const denom = 1 + n1.x * n2.x + n1.y * n2.y;
    if (denom < 1e-6) return null; // a spike folding back on itself
    const p = pts[i]!;
    out.push({ x: p.x + ((n1.x + n2.x) * d) / denom, y: p.y + ((n1.y + n2.y) * d) / denom });
  }
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const c = out[i]!;
    const e = out[(i + 1) % n]!;
    if ((e.x - c.x) * (b.x - a.x) + (e.y - c.y) * (b.y - a.y) <= TOL * TOL) return null;
  }
  if (Math.sign(signedArea2D(out)) !== Math.sign(signedArea2D(pts))) return null;
  return out;
}

/** The face's loops offset by d (positive = into the face), or null if too far. */
export function offsetFaceLoops(face: Face, d: number): Vec3[][] | null {
  const proj = new PlaneProjector(face.plane);
  const out: Vec3[][] = [];
  for (const loop of face.loops) {
    // Loops are CCW around the face normal; the projector's plane uses the same normal,
    // so the face interior is to the left of every loop in 2D.
    const off = offsetLoop2D(
      loop.map((v) => proj.to2D(v.pos)),
      d,
    );
    if (!off) return null;
    out.push(off.map((p) => proj.to3D(p)));
  }
  return out;
}

/**
 * SketchUp's Offset on a face: draws copies of its loops d inside it (d < 0:
 * outside), splitting it. Curves stay curves (a circle offsets to a circle).
 */
export function offsetFace(mesh: Mesh, face: Face, d: number, opts: DrawOptions = {}): boolean {
  if (Math.abs(d) <= TOL) return false;
  const loops = offsetFaceLoops(face, d);
  if (!loops) return false;
  // Remember which curve each original edge belonged to.
  const curvesOf = face.loops.map((loop) => loop.map((v, i) => mesh.edgeBetween(v, loop[(i + 1) % loop.length]!)?.curve ?? 0));
  const segments: [Vec3, Vec3][] = [];
  const segmentCurves: number[] = [];
  loops.forEach((loop, li) => {
    for (let i = 0; i < loop.length; i++) {
      segments.push([loop[i]!, loop[(i + 1) % loop.length]!]);
      segmentCurves.push(curvesOf[li]![i]!);
    }
  });
  drawSegments(mesh, segments, opts);
  // New curves for offset copies of curved edges.
  const remap = new Map<number, number>();
  segments.forEach((seg, i) => {
    const old = segmentCurves[i]!;
    if (!old) return;
    let id = remap.get(old);
    if (id === undefined) {
      const info = mesh.curves.get(old);
      id = mesh.addCurve(info ? offsetCurveInfo(info, seg[0]) : { kind: 'arc' });
      remap.set(old, id);
    }
    for (const e of edgesOnSegments(mesh, [seg])) e.curve = id;
  });
  return true;
}

function offsetCurveInfo(info: CurveInfo, onCurve: Vec3): CurveInfo {
  if (!info.center) return { kind: info.kind };
  return { kind: info.kind, center: info.center, normal: info.normal, radius: info.center.distanceTo(onCurve) };
}
