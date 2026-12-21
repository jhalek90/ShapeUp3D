import * as THREE from 'three';
import { closestLineParam, closestPointOnSegment, closestSegmentSegment, Plane, PlaneProjector, pointInPolygon2D, TOL, type Vec2, Vec3, type XYZ } from '../core/math';
import { faceContainsPoint, type Edge, type Face, type Guide, type Mesh, type Vertex } from '../core/Mesh';
import { curveTangents, endTangent } from '../core/curves';
import type { ForeignGeometry, ForeignPart, SnapExclusion } from '../core/scene';
import type { CameraController } from '../viewport/CameraController';
import { view } from '../viewport/viewTheme';

// Inference ("snapping"): turns a cursor position into a meaningful 3D point.
//
// Priority, highest first (as in SketchUp):
//   1. A lock (arrow keys / Shift) constrains everything to a line or plane.
//   2. Points: endpoints, midpoints, centers of circles and arcs, intersections
//      (edge with edge, edge through face), the origin.
//   3. On an edge.
//   4. Along a red/green/blue axis from the start point (lined up with a tracked
//      point when one is in line: "From Point").
//   5. Tangent (cyan) when the start point is the free end of an arc; parallel or
//      perpendicular (magenta) to the last edge hovered, from the start point.
//   6. "From Point": along an axis through a recently hovered endpoint/midpoint/centre.
//   7. On a face.
//   8. On a world axis.
//   9. A free point on the drawing plane.
// Geometry hidden behind the face under the cursor is ignored.
//
// The engine remembers the last edge hovered (the reference for parallel and
// perpendicular) and the last couple of points hovered (tracked points), as
// SketchUp does when you pause over geometry.
//
// With a line lock, hovering an edge or face stops the point exactly where the
// locked line meets it (draw "along red until that wall").

export type Axis = 'x' | 'y' | 'z';
export const AXIS_DIRS: Record<Axis, Vec3> = { x: Vec3.X, y: Vec3.Y, z: Vec3.Z };
/** Red / green / blue, lifted a little in the dark theme so they read on its background. */
export const AXIS_COLORS: Readonly<Record<Axis, string>> = {
  get x() {
    return view.inferX;
  },
  get y() {
    return view.inferY;
  },
  get z() {
    return view.inferZ;
  },
};
/** Parallel / perpendicular inference colour (SketchUp's magenta). */
export const MAGENTA = '#d61fd6';
/** Tangent inference colour (SketchUp's cyan). */
export const CYAN = '#18b8d2';
const AXIS_NAMES: Record<Axis, string> = { x: 'Red', y: 'Green', z: 'Blue' };

export type InferenceKind =
  | 'endpoint'
  | 'midpoint'
  | 'center'
  | 'intersection'
  | 'guide-point'
  | 'origin'
  | 'on-edge'
  | 'on-guide'
  | 'axis'
  | 'on-face'
  | 'on-axis'
  | 'parallel'
  | 'perpendicular'
  | 'tangent'
  | 'from-point'
  | 'free';

/**
 * Colour of the rubber band from the start point to an inferred point: the axis
 * colour along an axis, magenta when parallel/perpendicular, else none (black).
 */
export function inferenceColor(inf: Inference): string | undefined {
  if (inf.kind === 'parallel' || inf.kind === 'perpendicular') return MAGENTA;
  if (inf.kind === 'tangent') return CYAN;
  return inf.kind === 'axis' && inf.axis ? AXIS_COLORS[inf.axis] : undefined;
}

export interface Inference {
  point: Vec3;
  kind: InferenceKind;
  /** Tooltip text; empty for free points. */
  tooltip: string;
  vertex?: Vertex;
  edge?: Edge;
  face?: Face;
  guide?: Guide;
  /** For 'axis' / 'on-axis' and axis locks. */
  axis?: Axis;
  /** When a snapped point was projected onto a lock, the original point (drawn as a dotted guide). */
  ref?: Vec3;
  /** What `ref` was (e.g. "Endpoint"). */
  refTooltip?: string;
  /** Direction of a parallel / perpendicular / tangent line (for locking it). */
  dir?: Vec3;
  /** The reference edge of a parallel / perpendicular inference (drawn magenta). */
  refEdge?: readonly [Vec3, Vec3];
}

export type InferenceLock =
  | { kind: 'line'; origin: Vec3; dir: Vec3; axis?: Axis; tooltip: string; inferKind?: 'parallel' | 'perpendicular' | 'tangent'; refEdge?: readonly [Vec3, Vec3] }
  | { kind: 'plane'; plane: Plane; tooltip: string };

export interface InferenceQuery {
  /** Cursor position in viewport pixels. */
  x: number;
  y: number;
  ray: { origin: XYZ; direction: XYZ };
  /** Start point of the current operation; enables axis inference. */
  from?: Vec3;
  lock?: InferenceLock | null;
  /** Plane for free points (default: ground, or an axis plane through `from`). */
  plane?: Plane;
}

/** What the engine needs to know about the view. */
export interface InferenceView {
  /** Screen position in pixels, or null if not in front of the camera. */
  project(p: Vec3): { x: number; y: number } | null;
  readonly forward: Vec3;
  readonly position: Vec3;
  readonly focusDistance: number;
  readonly perspective: boolean;
}

/** Pick radii in pixels. */
const POINT_PX = 10;
const EDGE_PX = 7;
const AXIS_PX = 10;

export function viewFromCamera(camera: CameraController, size: () => { width: number; height: number }): InferenceView {
  const v = new THREE.Vector3();
  return {
    project(p) {
      if (camera.projection === 'perspective') {
        v.set(p.x, p.y, p.z);
        if (camera.depthOf(v) <= camera.perspective.near) return null;
      }
      v.set(p.x, p.y, p.z).project(camera.camera);
      const { width, height } = size();
      return { x: ((v.x + 1) / 2) * width, y: ((1 - v.y) / 2) * height };
    },
    get forward() {
      return Vec3.from(camera.forward);
    },
    get position() {
      return Vec3.from(camera.position);
    },
    get focusDistance() {
      return camera.distance;
    },
    get perspective() {
      return camera.projection === 'perspective';
    },
  };
}

export class InferenceEngine {
  /**
   * @param sources the mesh being edited, and (optionally) everything else in
   *   world coordinates — snapped to, but not edited (see core/scene.ts).
   */
  constructor(
    private readonly rawSources: () => { active: Mesh; foreign?: ForeignGeometry },
    private readonly view: InferenceView,
  ) {}

  private exclusion: SnapExclusion | null = null;
  private filtered: { from: ForeignGeometry; to: ForeignGeometry } | null = null;

  /**
   * Ignores geometry until called with null: Move sets this to the selection it
   * moves, so the moving part can't snap to itself.
   */
  exclude(ex: SnapExclusion | null): void {
    this.exclusion = ex;
    this.filtered = null;
  }

  /** What snapping sees: the sources minus any excluded geometry. */
  private sources(): { active: Mesh; foreign?: ForeignGeometry } {
    const s = this.rawSources();
    const ex = this.exclusion;
    if (!ex) return s;
    let foreign = s.foreign;
    if (foreign && ex.owners.size) {
      if (this.filtered?.from !== foreign) this.filtered = { from: foreign, to: { parts: foreign.parts.filter((p) => p.owner === undefined || !ex.owners.has(p.owner)) } };
      foreign = this.filtered.to;
    }
    return { active: ex.active, foreign };
  }

  /** Meshes to snap to: the active one first. */
  private meshes(): Mesh[] {
    const { active, foreign } = this.sources();
    return foreign ? [active, ...foreign.parts.map((p) => p.mesh)] : [active];
  }

  /**
   * Meshes worth checking for point/edge snaps near the cursor: the active mesh,
   * and parts whose on-screen bounds come within snapping range.
   */
  private nearMeshes(cursor: { x: number; y: number }): Mesh[] {
    const { active, foreign } = this.sources();
    const out = [active];
    for (const part of foreign?.parts ?? []) if (this.partNearCursor(part, cursor)) out.push(part.mesh);
    return out;
  }

  private partNearCursor(part: ForeignPart, cursor: { x: number; y: number }): boolean {
    if (!Number.isFinite(part.min.x)) return false; // empty
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < 8; i++) {
      const s = this.view.project(new Vec3(i & 1 ? part.max.x : part.min.x, i & 2 ? part.max.y : part.min.y, i & 4 ? part.max.z : part.min.z));
      if (!s) return true; // partly behind the camera: can't rule it out
      x0 = Math.min(x0, s.x);
      y0 = Math.min(y0, s.y);
      x1 = Math.max(x1, s.x);
      y1 = Math.max(y1, s.y);
    }
    const m = Math.max(POINT_PX, EDGE_PX);
    return cursor.x >= x0 - m && cursor.x <= x1 + m && cursor.y >= y0 - m && cursor.y <= y1 + m;
  }

  /** The foreign part an entity belongs to, if any. */
  private partOf(entity: Face | Edge): ForeignPart | undefined {
    const parts = this.sources().foreign?.parts ?? [];
    return parts.find((p) => ('outer' in entity ? p.mesh.faces.get(entity.id) === entity : p.mesh.edges.get(entity.id) === entity));
  }

  /** True if a face/edge belongs to the mesh being edited (so tools may change it). */
  isActive(entity: Face | Edge): boolean {
    const m = this.rawSources().active;
    return 'outer' in entity ? m.faces.get(entity.id) === entity : m.edges.get(entity.id) === entity;
  }

  infer(q: InferenceQuery): Inference {
    const origin = Vec3.from(q.ray.origin);
    const dir = Vec3.from(q.ray.direction).normalize();
    const cursor = { x: q.x, y: q.y };
    this.cursorRay = { origin, dir };

    const faceHit = this.raycastFaces(origin, dir);
    const visible = notBehind(faceHit?.face, dir);

    const point = this.nearestPoint(cursor, visible);
    const edge = point ? null : this.nearestEdge(cursor, origin, dir, visible);

    if (q.lock) return this.constrain(q.lock, point ?? edge, faceHit?.face ?? null, origin, dir, q);
    if (point) {
      this.track(point, q.from);
      return point;
    }
    if (edge) {
      if (edge.edge) this.refEdge = { a: edge.edge.v0.pos, b: edge.edge.v1.pos, normals: [...edge.edge.faces].map((f) => f.normal) };
      return edge;
    }
    if (q.from) {
      const tangents = this.tangentsAt(q.from);
      const axis = this.axisFrom(q.from, cursor, origin, dir, visible);
      if (axis) {
        const r = this.alignWithTracked(axis, q.from, cursor) ?? axis;
        // An axis that also runs on tangent to an arc ending here says so.
        const d = axis.axis ? AXIS_DIRS[axis.axis] : null;
        const onTangent = d && tangents.some((t) => Math.abs(d.dot(t)) > 1 - 1e-9 && r.point.sub(q.from!).dot(t) > 0);
        return onTangent && !r.refTooltip ? { ...r, refTooltip: 'Tangent to Arc' } : r;
      }
      const t = this.tangentLine(q.from, tangents, cursor, origin, dir, visible);
      if (t) return t;
      const pp = this.parallelPerpendicular(q, q.from, cursor, origin, dir, visible);
      if (pp) return pp;
    }
    const tracked = this.fromPoint(q.from, cursor, origin, dir, visible, faceHit?.face);
    if (tracked) return tracked;
    if (faceHit) return { point: faceHit.point, kind: 'on-face', tooltip: 'On Face', face: faceHit.face };
    if (!q.from) {
      const onAxis = this.onWorldAxis(cursor, origin, dir);
      if (onAxis) return onAxis;
    }
    return this.free(q, origin, dir);
  }

  // ---- Remembered references (parallel/perpendicular, From Point) ---------------

  /** The last edge hovered: reference for parallel / perpendicular inference. */
  private refEdge: { a: Vec3; b: Vec3; normals: Vec3[] } | null = null;
  /** Recently hovered points, newest first: tracked for "From Point". */
  private tracked: Vec3[] = [];

  /** Forgets the reference edge and tracked points. */
  clearReferences(): void {
    this.refEdge = null;
    this.tracked = [];
  }

  private track(inf: Inference, from: Vec3 | undefined): void {
    if (!['endpoint', 'midpoint', 'center', 'intersection', 'guide-point'].includes(inf.kind)) return;
    if (from && inf.point.distanceTo(from) <= TOL) return;
    this.tracked = [inf.point, ...this.tracked.filter((p) => p.distanceTo(inf.point) > TOL)].slice(0, 2);
  }

  /** A point along an axis from the start that lines up (along another axis) with a tracked point. */
  private alignWithTracked(axisInf: Inference, from: Vec3, cursor: { x: number; y: number }): Inference | null {
    const d = AXIS_DIRS[axisInf.axis!];
    for (const t of this.tracked) {
      if (t.distanceTo(from) <= TOL) continue;
      const p = from.addScaled(d, t.sub(from).dot(d));
      if (p.distanceTo(from) <= TOL || p.distanceTo(t) <= TOL) continue;
      const s = this.view.project(p);
      if (s && Math.hypot(s.x - cursor.x, s.y - cursor.y) < POINT_PX) return { ...axisInf, point: p, ref: t, refTooltip: 'From Point' };
    }
    return null;
  }

  /**
   * Which way geometry heads on out of a free end at `p` (in any snapped mesh):
   * an arc's true tangent (`curved`), or a single edge's direction. Null if `p`
   * isn't the free end of exactly one visible edge.
   */
  endTangent(p: Vec3): { dir: Vec3; curved: boolean } | null {
    for (const mesh of this.meshes()) {
      const v = mesh.vertexAt(p);
      if (!v) continue;
      const t = endTangent(mesh, v);
      if (t) return t;
    }
    return null;
  }

  /** Directions curves head on out of `p` where they end there (see curveTangents), in any snapped mesh. */
  tangentsAt(p: Vec3): Vec3[] {
    const out: Vec3[] = [];
    for (const mesh of this.meshes()) {
      const v = mesh.vertexAt(p);
      if (!v) continue;
      for (const t of curveTangents(mesh, v)) if (!out.some((o) => o.dot(t) > 1 - 1e-9)) out.push(t);
    }
    return out;
  }

  /** Cyan inference: a line on out of an arc ending at the start, along its tangent (forward only). */
  private tangentLine(from: Vec3, tangents: Vec3[], cursor: { x: number; y: number }, origin: Vec3, dir: Vec3, visible: (p: Vec3) => boolean): Inference | null {
    let best: Inference | null = null;
    let bestDist = AXIS_PX;
    for (const t of tangents) {
      if (Math.abs(t.dot(this.view.forward)) > 0.95) continue;
      const p = pointOnLineNearRay(from, t, origin, dir);
      if (!p || p.sub(from).dot(t) <= TOL || !visible(p)) continue;
      const s = this.view.project(p);
      const d = s ? Math.hypot(s.x - cursor.x, s.y - cursor.y) : Infinity;
      if (d < bestDist) {
        bestDist = d;
        best = { point: p, kind: 'tangent', tooltip: 'Tangent to Arc', dir: t };
      }
    }
    return best;
  }

  /** Magenta inference: the line from the start parallel or perpendicular to the reference edge. */
  private parallelPerpendicular(
    q: InferenceQuery,
    from: Vec3,
    cursor: { x: number; y: number },
    origin: Vec3,
    dir: Vec3,
    visible: (p: Vec3) => boolean,
  ): Inference | null {
    const ref = this.refEdge;
    if (!ref) return null;
    const d = ref.b.sub(ref.a);
    if (d.length() <= TOL) return null;
    const u = d.normalize();
    const candidates: { dir: Vec3; kind: 'parallel' | 'perpendicular' }[] = [{ dir: u, kind: 'parallel' }];
    const planeNormal = (q.plane ?? this.defaultPlane(from)).normal;
    for (const n of [...ref.normals, planeNormal]) {
      const perp = u.cross(n);
      if (perp.length() < 1e-6) continue;
      const pd = perp.normalize();
      if (!candidates.some((c) => Math.abs(c.dir.dot(pd)) > 1 - 1e-9)) candidates.push({ dir: pd, kind: 'perpendicular' });
    }
    let best: Inference | null = null;
    let bestDist = AXIS_PX;
    for (const c of candidates) {
      // Along an axis, the axis inference already says it (in its own colour).
      if ((['x', 'y', 'z'] as const).some((a) => Math.abs(AXIS_DIRS[a].dot(c.dir)) > 1 - 1e-9)) continue;
      if (Math.abs(c.dir.dot(this.view.forward)) > 0.95) continue;
      const p = pointOnLineNearRay(from, c.dir, origin, dir);
      if (!p || p.distanceTo(from) <= TOL || !visible(p)) continue;
      const s = this.view.project(p);
      if (!s) continue;
      const dist = Math.hypot(s.x - cursor.x, s.y - cursor.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = {
          point: p,
          kind: c.kind,
          tooltip: c.kind === 'parallel' ? 'Parallel to Edge' : 'Perpendicular to Edge',
          dir: c.dir,
          refEdge: [ref.a, ref.b],
        };
      }
    }
    return best;
  }

  /**
   * "From Point": a point along a red/green/blue line through a tracked point, so
   * you can line up with geometry without touching it. Over a face, only lines in
   * the face's plane count (a line poking out of it would pull the cursor off it).
   */
  private fromPoint(
    from: Vec3 | undefined,
    cursor: { x: number; y: number },
    origin: Vec3,
    dir: Vec3,
    visible: (p: Vec3) => boolean,
    face: Face | undefined,
  ): Inference | null {
    let best: Inference | null = null;
    let bestDist = EDGE_PX;
    for (const t of this.tracked) {
      if (from && t.distanceTo(from) <= TOL) continue;
      for (const axis of ['x', 'y', 'z'] as const) {
        if (this.facesViewer(axis)) continue;
        if (face && (!face.plane.contains(t) || Math.abs(face.normal.dot(AXIS_DIRS[axis])) > 1e-6)) continue;
        const p = pointOnLineNearRay(t, AXIS_DIRS[axis], origin, dir);
        if (!p || p.distanceTo(t) <= TOL || !visible(p)) continue;
        const s = this.view.project(p);
        if (!s) continue;
        const dist = Math.hypot(s.x - cursor.x, s.y - cursor.y);
        if (dist < bestDist) {
          bestDist = dist;
          best = { point: p, kind: 'from-point', tooltip: 'From Point', axis, ref: t, face };
        }
      }
    }
    return best;
  }

  /**
   * The edge or face under the cursor, for selecting. Edges win when within a few
   * pixels; hidden geometry is ignored. `point` is where the cursor ray meets it.
   */
  pick(q: Pick<InferenceQuery, 'x' | 'y' | 'ray'>, only?: 'edge' | 'face'): PickResult | null {
    const origin = Vec3.from(q.ray.origin);
    const dir = Vec3.from(q.ray.direction).normalize();
    this.cursorRay = { origin, dir };
    const faceHit = this.raycastFaces(origin, dir);
    let hit: { edge?: Edge; face?: Face; point: Vec3 } | null = null;
    if (only !== 'face') {
      const edge = this.nearestEdge({ x: q.x, y: q.y }, origin, dir, notBehind(faceHit?.face, dir));
      if (edge?.edge) hit = { edge: edge.edge, point: edge.point };
    }
    if (!hit && faceHit && only !== 'edge') hit = { face: faceHit.face, point: faceHit.point };
    if (!hit) return null;
    const entity = (hit.edge ?? hit.face)!;
    if (this.isActive(entity)) return hit;
    // Foreign geometry: a group/component in the active mesh, or something outside the open group.
    const instance = this.partOf(entity)?.owner;
    return instance !== undefined ? { instance, point: hit.point } : { outside: true, point: hit.point };
  }

  /**
   * The colour shown by the face under the cursor (for the eyedropper), anywhere in
   * the model: undefined if there's no face, null for the default. For a face of
   * the active mesh, only its own material (the caller adds the open group's).
   */
  sampleColour(q: Pick<InferenceQuery, 'ray'>): { material: string | null; active: boolean } | undefined {
    const hit = this.raycastFaces(Vec3.from(q.ray.origin), Vec3.from(q.ray.direction).normalize());
    if (!hit) return undefined;
    if (this.isActive(hit.face)) return { material: hit.face.material, active: true };
    return { material: hit.face.material ?? this.partOf(hit.face)?.inherited ?? null, active: false };
  }

  /** Screen position (viewport pixels) of a world point, or null if behind the camera. */
  screen(p: Vec3): { x: number; y: number } | null {
    return this.view.project(p);
  }

  /** The axis-aligned plane through `p` that's most sensible to draw on from this view. */
  defaultPlane(p: Vec3): Plane {
    const f = this.view.forward;
    // Ground-parallel unless looking almost horizontally; then the wall facing the camera.
    if (Math.abs(f.z) >= 0.2) return Plane.fromPointNormal(p, Vec3.Z);
    return Plane.fromPointNormal(p, Math.abs(f.x) > Math.abs(f.y) ? Vec3.X : Vec3.Y);
  }

  // ---- Candidates ----------------------------------------------------------

  private nearestPoint(cursor: { x: number; y: number }, visible: (p: Vec3) => boolean): Inference | null {
    let best: Inference | null = null;
    let bestDist = POINT_PX;
    const consider = (p: Vec3, make: () => Inference) => {
      const s = this.view.project(p);
      if (!s) return;
      const d = Math.hypot(s.x - cursor.x, s.y - cursor.y);
      if (d < bestDist && visible(p)) {
        bestDist = d;
        best = make();
      }
    };
    for (const mesh of this.nearMeshes(cursor)) {
      for (const v of mesh.vertices.values()) {
        let shown = false;
        for (const e of v.edges) if (isVisibleEdge(e)) shown = true;
        if (!shown) continue;
        consider(v.pos, () => ({ point: v.pos, kind: 'endpoint', tooltip: 'Endpoint', vertex: v }));
      }
      for (const e of mesh.edges.values()) {
        if (!isVisibleEdge(e)) continue;
        const m = e.midpoint;
        consider(m, () => ({ point: m, kind: 'midpoint', tooltip: 'Midpoint', edge: e }));
      }
      for (const c of mesh.curves.values()) {
        const center = c.center;
        if (center) consider(center, () => ({ point: center, kind: 'center', tooltip: 'Center' }));
      }
      for (const g of mesh.guides.values()) {
        if (g.kind === 'point') consider(g.point, () => ({ point: g.point, kind: 'guide-point', tooltip: 'Guide Point', guide: g }));
      }
    }
    consider(Vec3.ZERO, () => ({ point: Vec3.ZERO, kind: 'origin', tooltip: 'Origin' }));
    this.intersections(cursor, consider);
    return best;
  }

  /**
   * Intersection points near the cursor: edges and guide lines crossing each other
   * (geometry that wasn't drawn into each other, e.g. after a move, or guides
   * crossing edges), and edges or guides passing through faces.
   */
  private intersections(cursor: { x: number; y: number }, consider: (p: Vec3, make: () => Inference) => void): void {
    const near = this.linears(cursor).filter((l) => {
      const d = this.screenDistance(cursor, l);
      return d !== null && d < POINT_PX;
    });
    const isEnd = (p: Vec3, l: Linear) => l.segment && (p.equals(l.a) || p.equals(l.a.add(l.dir)));
    const hit = (p: Vec3, l: Linear): Inference => ({ point: p, kind: 'intersection', tooltip: 'Intersection', edge: l.edge, guide: l.guide });
    for (let i = 0; i < near.length; i++) {
      for (let j = i + 1; j < near.length; j++) {
        const a = near[i]!;
        const b = near[j]!;
        const p = meet(a, b);
        if (!p) continue;
        if (isEnd(p, a) && isEnd(p, b)) continue; // a shared corner is just an endpoint
        consider(p, () => hit(p, a));
      }
    }
    // Edges and guides passing through faces.
    const faces = this.nearMeshes(cursor).flatMap((m) => [...m.faces.values()]);
    for (const l of near) {
      for (const f of faces) {
        const plane = f.plane;
        const denom = plane.normal.dot(l.dir);
        if (Math.abs(denom) < 1e-12) continue;
        const t = -plane.signedDistance(l.a) / denom;
        const p = l.a.addScaled(l.dir, t);
        if (l.segment && (p.distanceTo(l.a) <= TOL || p.distanceTo(l.a.add(l.dir)) <= TOL || t < 0 || t > 1)) continue;
        if (faceContainsPoint(f, p)) consider(p, () => hit(p, l));
      }
    }
  }

  /** Visible edges (segments) and guide lines (infinite) near the cursor, for line snapping. */
  private linears(cursor: { x: number; y: number }): Linear[] {
    const out: Linear[] = [];
    // Guide lines are infinite, so they're taken from every mesh; edges only from nearby ones.
    const near = new Set(this.nearMeshes(cursor));
    for (const mesh of this.meshes()) {
      if (!near.has(mesh)) {
        for (const g of mesh.guides.values()) if (g.kind === 'line') out.push({ a: g.point, dir: g.dir, segment: false, guide: g });
        continue;
      }
      for (const e of mesh.edges.values()) {
        if (isVisibleEdge(e)) out.push({ a: e.v0.pos, dir: e.v1.pos.sub(e.v0.pos), segment: true, edge: e });
      }
      for (const g of mesh.guides.values()) {
        if (g.kind === 'line') out.push({ a: g.point, dir: g.dir, segment: false, guide: g });
      }
    }
    return out;
  }

  /** Screen distance from the cursor to an edge or guide line, or null if it's off screen. */
  private screenDistance(cursor: { x: number; y: number }, l: Linear): number | null {
    if (l.segment) {
      const a = this.view.project(l.a);
      const b = this.view.project(l.a.add(l.dir));
      return a && b ? distanceToSegment2D(cursor, a, b) : null;
    }
    // An infinite line: project a short piece of it around the point nearest the cursor.
    const around = l.a.addScaled(l.dir, this.lineParamNearCursor(l) ?? 0);
    const step = l.dir.normalize().scale(this.view.focusDistance * 0.05);
    const a = this.view.project(around.sub(step));
    const b = this.view.project(around.add(step));
    if (!a || !b) return null;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) return Math.hypot(cursor.x - a.x, cursor.y - a.y);
    return Math.abs((cursor.x - a.x) * dy - (cursor.y - a.y) * dx) / len;
  }

  private cursorRay: { origin: Vec3; dir: Vec3 } | null = null;

  private lineParamNearCursor(l: Linear): number | null {
    const ray = this.cursorRay;
    return ray ? closestLineParam(l.a, l.dir, ray.origin, ray.dir) : null;
  }

  private nearestEdge(cursor: { x: number; y: number }, origin: Vec3, dir: Vec3, visible: (p: Vec3) => boolean): Inference | null {
    let best: Inference | null = null;
    let bestDist = EDGE_PX;
    for (const l of this.linears(cursor)) {
      const d = this.screenDistance(cursor, l);
      if (d === null || d >= bestDist) continue;
      // The 3D point on the edge / guide nearest the cursor ray.
      let s = closestLineParam(l.a, l.dir, origin, dir) ?? 0;
      if (l.segment) s = Math.min(1, Math.max(0, s));
      const p = l.a.addScaled(l.dir, s);
      if (!visible(p)) continue;
      bestDist = d;
      best = l.edge ? { point: p, kind: 'on-edge', tooltip: 'On Edge', edge: l.edge } : { point: p, kind: 'on-guide', tooltip: 'On Guide', guide: l.guide };
    }
    return best;
  }

  /** The guide (line or point) under the cursor, for erasing. */
  pickGuide(q: Pick<InferenceQuery, 'x' | 'y' | 'ray'>): Guide | null {
    const origin = Vec3.from(q.ray.origin);
    const dir = Vec3.from(q.ray.direction).normalize();
    this.cursorRay = { origin, dir };
    const cursor = { x: q.x, y: q.y };
    let best: Guide | null = null;
    let bestDist = EDGE_PX;
    for (const g of this.sources().active.guides.values()) {
      let d: number | null;
      if (g.kind === 'point') {
        const s = this.view.project(g.point);
        d = s ? Math.hypot(s.x - cursor.x, s.y - cursor.y) : null;
      } else {
        d = this.screenDistance(cursor, { a: g.point, dir: g.dir, segment: false, guide: g });
      }
      if (d !== null && d < bestDist) {
        bestDist = d;
        best = g;
      }
    }
    return best;
  }

  private axisFrom(from: Vec3, cursor: { x: number; y: number }, origin: Vec3, dir: Vec3, visible: (p: Vec3) => boolean): Inference | null {
    let best: Inference | null = null;
    let bestDist = AXIS_PX;
    for (const axis of ['x', 'y', 'z'] as const) {
      if (this.facesViewer(axis)) continue;
      const p = pointOnLineNearRay(from, AXIS_DIRS[axis], origin, dir);
      if (!p || p.distanceTo(from) <= TOL || !visible(p)) continue;
      const s = this.view.project(p);
      if (!s) continue;
      const d = Math.hypot(s.x - cursor.x, s.y - cursor.y);
      if (d < bestDist) {
        bestDist = d;
        best = { point: p, kind: 'axis', tooltip: `On ${AXIS_NAMES[axis]} Axis`, axis };
      }
    }
    return best;
  }

  /**
   * An axis pointing (nearly) straight at the viewer, like blue in Top view, shows
   * on screen as a short foreshortened stub; snapping to it would pull the cursor far
   * above or below the drawing plane. Skip it (arrow keys can still lock it).
   */
  private facesViewer(axis: Axis): boolean {
    return Math.abs(AXIS_DIRS[axis].dot(this.view.forward)) > 0.95;
  }

  private onWorldAxis(cursor: { x: number; y: number }, origin: Vec3, dir: Vec3): Inference | null {
    let best: Inference | null = null;
    let bestDist = EDGE_PX;
    for (const axis of ['x', 'y', 'z'] as const) {
      if (this.facesViewer(axis)) continue;
      const p = pointOnLineNearRay(Vec3.ZERO, AXIS_DIRS[axis], origin, dir);
      if (!p) continue;
      const s = this.view.project(p);
      if (!s) continue;
      const d = Math.hypot(s.x - cursor.x, s.y - cursor.y);
      if (d < bestDist) {
        bestDist = d;
        best = { point: p, kind: 'on-axis', tooltip: `On ${AXIS_NAMES[axis]} Axis`, axis };
      }
    }
    return best;
  }

  private constrain(lock: InferenceLock, snap: Inference | null, face: Face | null, origin: Vec3, dir: Vec3, q: InferenceQuery): Inference {
    if (lock.kind === 'line') {
      const ldir = lock.dir.normalize();
      const result = (p: Vec3, ref: Vec3 | undefined, refTooltip: string | undefined): Inference => ({
        point: p,
        kind: lock.inferKind ?? 'axis',
        tooltip: lock.tooltip,
        axis: lock.axis,
        dir: lock.inferKind ? ldir : undefined,
        refEdge: lock.refEdge,
        ref: ref && !ref.equals(p) ? ref : undefined,
        refTooltip,
      });
      if (snap?.kind === 'on-edge' && snap.edge) {
        // Where the locked line passes closest to the edge (exactly through it if they meet).
        const e = snap.edge;
        const s = closestLineParam(lock.origin, ldir, e.v0.pos, e.v1.pos.sub(e.v0.pos));
        if (s !== null) {
          const p = lock.origin.addScaled(ldir, s);
          return result(p, closestPointOnSegment(p, e.v0.pos, e.v1.pos).point, 'On Edge');
        }
      }
      if (snap?.kind === 'on-guide' && snap.guide?.kind === 'line') {
        const g = snap.guide;
        const s = closestLineParam(lock.origin, ldir, g.point, g.dir);
        if (s !== null) return result(lock.origin.addScaled(ldir, s), undefined, 'On Guide');
      }
      if (snap) return result(lock.origin.addScaled(ldir, snap.point.sub(lock.origin).dot(ldir)), snap.point, snap.tooltip);
      if (face) {
        // Where the locked line pierces the face under the cursor (not its own start face).
        const t = face.plane.intersectRay(lock.origin, ldir);
        if (t !== null && Math.abs(t) > TOL) {
          const p = lock.origin.addScaled(ldir, t);
          if (faceContainsPoint(face, p)) return result(p, undefined, 'On Face');
        }
      }
      return result(pointOnLineNearRay(lock.origin, ldir, origin, dir) ?? lock.origin, undefined, undefined);
    }
    if (snap) {
      const p = lock.plane.projectPoint(snap.point);
      return { point: p, kind: 'on-face', tooltip: lock.tooltip, ref: snap.point.equals(p) ? undefined : snap.point, refTooltip: snap.tooltip };
    }
    const t = lock.plane.intersectRay(origin, dir);
    if (t === null) return this.free(q, origin, dir);
    return { point: origin.addScaled(dir, t), kind: 'on-face', tooltip: lock.tooltip };
  }

  private free(q: InferenceQuery, origin: Vec3, dir: Vec3): Inference {
    const plane = q.plane ?? (q.from ? this.defaultPlane(q.from) : Plane.fromPointNormal(Vec3.ZERO, Vec3.Z));
    const t = plane.intersectRay(origin, dir);
    if (t !== null && (t > 0 || !this.view.perspective)) {
      const p = origin.addScaled(dir, t);
      // Points near the horizon are too far away to be useful.
      if (Math.abs(p.sub(this.view.position).dot(this.view.forward)) < this.view.focusDistance * 100) {
        return { point: p, kind: 'free', tooltip: '' };
      }
    }
    // Fall back to a point at the depth of the start point (or the focus distance).
    const depth = q.from ? q.from.sub(this.view.position).dot(this.view.forward) : this.view.focusDistance;
    const along = dir.dot(this.view.forward);
    const originDepth = origin.sub(this.view.position).dot(this.view.forward);
    const s = Math.abs(along) < 1e-12 ? 0 : (depth - originDepth) / along;
    return { point: origin.addScaled(dir, s), kind: 'free', tooltip: '' };
  }

  /** Nearest face hit by the ray. */
  private raycastFaces(origin: Vec3, dir: Vec3): { face: Face; point: Vec3; t: number } | null {
    let best: { face: Face; point: Vec3; t: number } | null = null;
    const consider = (face: Face, inside: (p: Vec3) => boolean, plane: Plane) => {
      const t = plane.intersectRay(origin, dir);
      if (t === null || (this.view.perspective && t <= 0) || (best && t >= best.t)) return;
      const p = origin.addScaled(dir, t);
      if (inside(p)) best = { face, point: p, t };
    };
    const { active, foreign } = this.sources();
    for (const face of active.faces.values()) consider(face, (p) => faceContainsPoint(face, p), face.plane);
    for (const part of foreign?.parts ?? []) {
      if (!rayHitsBox(origin, dir, part.min, part.max)) continue;
      for (const fd of faceData(part)) consider(fd.face, (p) => fd.contains(p), fd.plane);
    }
    return best;
  }
}

interface FaceData {
  face: Face;
  plane: Plane;
  contains(p: Vec3): boolean;
}

/** Face outlines of a foreign part, precomputed once (parts don't change while cached). */
const faceDataCache = new WeakMap<ForeignPart, FaceData[]>();

function faceData(part: ForeignPart): FaceData[] {
  let data = faceDataCache.get(part);
  if (data) return data;
  data = [...part.mesh.faces.values()].map((face) => {
    const plane = face.plane;
    const proj = new PlaneProjector(plane);
    const outer: Vec2[] = face.outer.map((v) => proj.to2D(v.pos));
    const holes: Vec2[][] = face.holes.map((h) => h.map((v) => proj.to2D(v.pos)));
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const q of outer) {
      x0 = Math.min(x0, q.x);
      y0 = Math.min(y0, q.y);
      x1 = Math.max(x1, q.x);
      y1 = Math.max(y1, q.y);
    }
    return {
      face,
      plane,
      contains(p: Vec3) {
        const q = proj.to2D(p);
        if (q.x < x0 || q.x > x1 || q.y < y0 || q.y > y1) return false;
        return pointInPolygon2D(q, outer) && !holes.some((h) => pointInPolygon2D(q, h));
      },
    };
  });
  faceDataCache.set(part, data);
  return data;
}

/** Slab test: does the ray (forwards or backwards for parallel views) pass through the box? */
function rayHitsBox(origin: Vec3, dir: Vec3, min: Vec3, max: Vec3): boolean {
  let t0 = -Infinity;
  let t1 = Infinity;
  for (const k of ['x', 'y', 'z'] as const) {
    const o = origin[k];
    const d = dir[k];
    if (Math.abs(d) < 1e-15) {
      if (o < min[k] - TOL || o > max[k] + TOL) return false;
      continue;
    }
    let a = (min[k] - TOL - o) / d;
    let b = (max[k] + TOL - o) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return false;
  }
  return true;
}

/** Soft and hidden edges aren't drawn, so they aren't snapped to either. */
function isVisibleEdge(e: Edge): boolean {
  return !e.soft && !e.hidden;
}

/**
 * Visibility test for points near the cursor: hidden if behind the plane of the face
 * under the cursor. Points on that face (its edges and corners) stay visible.
 */
function notBehind(face: Face | undefined, rayDir: Vec3): (p: Vec3) => boolean {
  if (!face) return () => true;
  const plane = face.plane;
  // Sign of the side the viewer is on.
  const viewerSide = plane.normal.dot(rayDir) < 0 ? 1 : -1;
  return (p) => plane.signedDistance(p) * viewerSide >= -TOL * 10;
}

/** Point on the line (a, dir) closest to the ray, or null if they're parallel. */
function pointOnLineNearRay(a: Vec3, dir: Vec3, origin: Vec3, rayDir: Vec3): Vec3 | null {
  const s = closestLineParam(a, dir, origin, rayDir);
  return s === null ? null : a.addScaled(dir, s);
}

/**
 * What's under the cursor: an edge or face of the mesh being edited, a group or
 * component in it (by instance id), or something outside the group being edited.
 */
export interface PickResult {
  edge?: Edge;
  face?: Face;
  instance?: number;
  outside?: true;
  point: Vec3;
}

/** An edge (segment from a to a + dir) or a guide line (infinite through a along dir). */
interface Linear {
  a: Vec3;
  dir: Vec3;
  segment: boolean;
  edge?: Edge;
  guide?: Guide;
}

/** Where two edges / guide lines meet (within tolerance), or null. */
function meet(l1: Linear, l2: Linear): Vec3 | null {
  if (l1.segment && l2.segment) {
    const c = closestSegmentSegment(l1.a, l1.a.add(l1.dir), l2.a, l2.a.add(l2.dir));
    return c.distance <= TOL ? c.p.lerp(c.q, 0.5) : null;
  }
  const s = closestLineParam(l1.a, l1.dir, l2.a, l2.dir);
  const t = closestLineParam(l2.a, l2.dir, l1.a, l1.dir);
  if (s === null || t === null) return null;
  const inRange = (l: Linear, x: number) => !l.segment || (x >= -1e-9 && x <= 1 + 1e-9);
  if (!inRange(l1, s) || !inRange(l2, t)) return null;
  const p = l1.a.addScaled(l1.dir, s);
  const q = l2.a.addScaled(l2.dir, t);
  return p.distanceTo(q) <= TOL ? p.lerp(q, 0.5) : null;
}

function distanceToSegment2D(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
