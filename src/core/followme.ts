import { buildFromTriangles } from './importMesh';
import { newellNormal, Plane, PlaneProjector, TOL, Vec3 } from './math';
import { isSmoothCurve, Mesh, type Edge, type Face, type Vertex } from './Mesh';
import { analyzeMesh, edgeDirection, isWatertight } from './solid';
import type { Triangle } from './stl';
import { rotation } from './transform';
import { interiorPoint2D, triangulate2D, triangulateFace } from './triangulate';

// Follow Me: a profile face swept along a path (a chain of edges, or a face's
// perimeter), or revolved around an axis (lathe).
//
// The sweep is built as a list of cross-sections, one per path vertex. The first
// section is the profile itself; each next one is the previous section carried along
// the path segment until it meets the mitre plane at the next path vertex (the plane
// bisecting the two segments there), so corners are mitred and a profile drawn square
// to the path stays square to it. For a closed path the sweep starts at the path
// vertex nearest the profile and wraps around. A revolve rotates the profile in equal
// steps around the axis. The sections are then joined by side bands (plus end caps
// for an open path) into triangles, which go through the STL-import path
// (buildFromTriangles: weld, merge coplanar triangles into faces) to give a clean
// solid. Edges along curved parts of the path or profile are made soft and smooth.
//
// No three.js here; merging the result into a solid it touches is in
// solids/followme.ts (it needs the Manifold kernel).

/** One loop of the profile: points in order, and whether the sweep edge through each point is smooth. */
export interface ProfileLoop {
  points: Vec3[];
  /** smooth[j]: the two profile edges meeting at points[j] belong to one circle/arc. */
  smooth: boolean[];
}

/** The profile face's outline (first loop) and holes, in its own winding (outer counter-clockwise around normal). */
export interface Profile {
  loops: ProfileLoop[];
  normal: Vec3;
}

/** A path as points in order. */
export interface SweepPath {
  points: Vec3[];
  closed: boolean;
  /** smooth[i]: the path edges meeting at points[i] belong to one circle/arc. */
  smooth: boolean[];
}

/** Cross-sections of a sweep: sections[s][loop][point]. */
export interface Sections {
  sections: Vec3[][][];
  /** True if the last section connects back to the first (closed path, full revolve): no end caps. */
  closed: boolean;
  /** jointSmooth[s]: the edges of section s between bands are smooth (curved path there). */
  jointSmooth: boolean[];
}

/** Sweep triangles, outward-facing, and the segments whose edges should be soft and smooth. */
export interface SweepSolid {
  triangles: Triangle[];
  smoothSegments: [Vec3, Vec3][];
}

/** Revolve around an axis line. */
export interface RevolveAxis {
  point: Vec3;
  dir: Vec3;
  /** Radians; positive turns counter-clockwise looking down the axis. ±2π = full turn. */
  angle: number;
  segments: number;
}

export const DEFAULT_REVOLVE_SEGMENTS = 24;

function sameSmoothCurve(mesh: Mesh, a: Edge | undefined, b: Edge | undefined): boolean {
  return !!a && !!b && a.curve !== 0 && a.curve === b.curve && isSmoothCurve(mesh.curves.get(a.curve)?.kind);
}

function smoothFlags(mesh: Mesh, loop: readonly Vertex[], closed: boolean): boolean[] {
  const n = loop.length;
  return loop.map((v, i) => {
    if (!closed && (i === 0 || i === n - 1)) return false;
    const prev = mesh.edgeBetween(loop[(i - 1 + n) % n]!, v);
    const next = mesh.edgeBetween(v, loop[(i + 1) % n]!);
    return sameSmoothCurve(mesh, prev, next);
  });
}

export function profileFromFace(mesh: Mesh, face: Face): Profile {
  return {
    loops: face.loops.map((l) => straighten(l.map((v) => v.pos), smoothFlags(mesh, l, true), true)).map(({ points, smooth }) => ({ points, smooth })),
    normal: face.normal,
  };
}

/**
 * Without points the outline runs straight through (e.g. where a path's end split a
 * profile edge): they add nothing to the shape and would leave collinear seams.
 */
function straighten(points: readonly Vec3[], smooth: readonly boolean[], closed: boolean): { points: Vec3[]; smooth: boolean[] } {
  const pts = [...points];
  const sm = [...smooth];
  for (let changed = true; changed && pts.length > 3; ) {
    changed = false;
    for (let i = 0; i < pts.length && pts.length > (closed ? 3 : 2); i++) {
      if (!closed && (i === 0 || i === pts.length - 1)) continue;
      const a = pts[(i - 1 + pts.length) % pts.length]!;
      const b = pts[i]!;
      const c = pts[(i + 1) % pts.length]!;
      const u = b.sub(a);
      const w = c.sub(b);
      if (u.length() <= TOL || w.length() <= TOL) continue;
      if (u.normalize().cross(w.normalize()).length() < 1e-9 && u.dot(w) > 0) {
        pts.splice(i, 1);
        sm.splice(i, 1);
        changed = true;
        i--;
      }
    }
  }
  return { points: pts, smooth: sm };
}

/** The perimeter (outer loop) of a face as a closed path. */
export function pathFromFace(mesh: Mesh, face: Face): SweepPath {
  return { points: face.outer.map((v) => v.pos), closed: true, smooth: smoothFlags(mesh, face.outer, true) };
}

/**
 * Orders edges into one chain (open, or closed if it forms a loop). Returns an
 * error message if they branch or don't connect.
 */
export function pathFromEdges(mesh: Mesh, edges: readonly Edge[]): SweepPath | string {
  const set = new Set(edges);
  if (set.size === 0) return 'Pick the path: one or more connected edges.';
  const degree = new Map<Vertex, Edge[]>();
  for (const e of set) for (const v of [e.v0, e.v1]) (degree.get(v) ?? degree.set(v, []).get(v)!).push(e);
  for (const list of degree.values()) if (list.length > 2) return 'The path branches: pick edges that form a single chain.';
  const ends = [...degree].filter(([, l]) => l.length === 1).map(([v]) => v);
  const closed = ends.length === 0;
  let v = closed ? set.values().next().value!.v0 : ends[0]!;
  const loop: Vertex[] = [v];
  const used = new Set<Edge>();
  for (;;) {
    const next = degree.get(v)!.find((e) => !used.has(e));
    if (!next) break;
    used.add(next);
    v = next.other(v);
    if (closed && v === loop[0]) break;
    loop.push(v);
  }
  if (used.size !== set.size) return "The path's edges don't connect into one chain.";
  return { points: loop.map((x) => x.pos), closed, smooth: smoothFlags(mesh, loop, closed) };
}

/**
 * The path picked by clicking one edge: the whole curve it belongs to (circle,
 * arc), extended through loose edges as long as the chain continues unambiguously
 * (a vertex where exactly one other loose edge goes on). Edges in `exclude` (the
 * profile's own) are never used.
 */
export function chainFrom(mesh: Mesh, edge: Edge, exclude: ReadonlySet<Edge> = new Set()): Edge[] {
  const chain = new Set<Edge>();
  const addWhole = (e: Edge) => {
    const list = e.curve ? mesh.curveEdges(e.curve) : [e];
    for (const x of list) if (!exclude.has(x)) chain.add(x);
    if (!chain.has(e) && !exclude.has(e)) chain.add(e);
  };
  addWhole(edge);
  if ([...chain].some((e) => e.faces.size > 0)) return [...chain];
  for (let guard = 0; guard < 10000; guard++) {
    let grew = false;
    const count = new Map<Vertex, number>();
    for (const e of chain) for (const v of [e.v0, e.v1]) count.set(v, (count.get(v) ?? 0) + 1);
    for (const [v, n] of count) {
      if (n !== 1) continue;
      const others = [...v.edges].filter((x) => !chain.has(x) && !exclude.has(x));
      if (others.length !== 1 || others[0]!.faces.size > 0) continue;
      addWhole(others[0]!);
      grew = true;
      break;
    }
    if (!grew) break;
  }
  return [...chain];
}

function centroid(points: readonly Vec3[]): Vec3 {
  return points.reduce((s, p) => s.add(p), new Vec3()).scale(1 / Math.max(1, points.length));
}

/** Without consecutive duplicate points (and, for a closed path, a repeated first point at the end). */
function dedupe(points: readonly Vec3[], smooth: readonly boolean[], closed: boolean): { points: Vec3[]; smooth: boolean[] } {
  const pts: Vec3[] = [];
  const sm: boolean[] = [];
  points.forEach((p, i) => {
    if (pts.length && pts[pts.length - 1]!.distanceTo(p) <= TOL) return;
    pts.push(p);
    sm.push(smooth[i] ?? false);
  });
  if (closed && pts.length > 1 && pts[0]!.distanceTo(pts[pts.length - 1]!) <= TOL) {
    pts.pop();
    sm.pop();
  }
  return { points: pts, smooth: sm };
}

/** Moves every point along `dir` until it reaches the plane; null if a point would move backwards or not at all. */
function carry(section: Vec3[][], dir: Vec3, plane: Plane): Vec3[][] | null {
  const denom = plane.normal.dot(dir);
  if (Math.abs(denom) < 1e-9) return null;
  const out: Vec3[][] = [];
  for (const loop of section) {
    const next: Vec3[] = [];
    for (const p of loop) {
      const t = -plane.signedDistance(p) / denom;
      if (t <= TOL) return null;
      next.push(p.addScaled(dir, t));
    }
    out.push(next);
  }
  return out;
}

const TOO_TIGHT = 'The profile is too big for a bend in the path (the sweep would fold over itself). Use a smaller profile or a gentler path.';

/** Cross-sections of the profile swept along the path (mitred at every path vertex). */
export function sweepSections(profile: Profile, path: SweepPath): Sections | string {
  const deduped = dedupe(path.points, path.smooth, path.closed);
  const { points, smooth } = straighten(deduped.points, deduped.smooth, path.closed);
  const n = points.length;
  if (n < 2 || (path.closed && n < 3)) return 'The path is too short.';
  const loops = profile.loops.map((l) => l.points);
  const center = centroid(loops[0]!);

  if (!path.closed) {
    let pts = points;
    let sm = smooth;
    // Start from the end nearest the profile.
    if (center.distanceTo(pts[n - 1]!) < center.distanceTo(pts[0]!)) {
      pts = [...pts].reverse();
      sm = [...sm].reverse();
    }
    const dirs = pts.slice(1).map((p, i) => p.sub(pts[i]!).normalize());
    const first = dirs[0]!;
    if (Math.abs(profile.normal.dot(first)) < 0.02) return 'The profile lies along the path: draw it across the path (e.g. square to its first edge).';
    const sections: Vec3[][][] = [loops];
    for (let i = 1; i < n - 1; i++) {
      const m = dirs[i - 1]!.add(dirs[i]!);
      if (m.length() < 1e-6) return 'The path doubles back on itself.';
      const next = carry(sections[i - 1]!, dirs[i - 1]!, Plane.fromPointNormal(pts[i]!, m.normalize()));
      if (!next) return TOO_TIGHT;
      sections.push(next);
    }
    // End plane: the profile's plane turned the way the path turned from its first to its last edge,
    // so a single straight edge is a plain extrusion and a square profile ends square.
    const last = dirs[dirs.length - 1]!;
    const pn = profile.normal.dot(first) > 0 ? profile.normal : profile.normal.negate();
    const axis = first.cross(last);
    const angle = Math.atan2(axis.length(), first.dot(last));
    const endNormal = axis.length() > 1e-9 ? rotation(new Vec3(), axis, angle)(pn) : first.dot(last) > 0 ? pn : pn.negate();
    const end = carry(sections[n - 2]!, last, Plane.fromPointNormal(pts[n - 1]!, endNormal));
    if (!end) return TOO_TIGHT;
    sections.push(end);
    return { sections, closed: false, jointSmooth: sm.map((s, i) => s && i > 0 && i < n - 1) };
  }

  // Closed path: start at the vertex nearest the profile, with the profile laid onto its mitre plane.
  const dirs = points.map((p, i) => points[(i + 1) % n]!.sub(p).normalize());
  const mitre = points.map((_, i) => dirs[(i - 1 + n) % n]!.add(dirs[i]!));
  if (mitre.some((m) => m.length() < 1e-6)) return 'The path doubles back on itself.';
  let k = 0;
  for (let i = 1; i < n; i++) if (points[i]!.distanceTo(center) < points[k]!.distanceTo(center)) k = i;
  const startPlane = Plane.fromPointNormal(points[k]!, mitre[k]!.normalize());
  // Slide the profile onto that mitre plane along whichever of the two path edges there it
  // crosses most squarely (a chamfer profile drawn at a box corner keeps its size). A profile
  // already lying in the mitre plane (the usual lathe setup) doesn't move.
  const din = dirs[(k - 1 + n) % n]!;
  const dout = dirs[k]!;
  const slide = Math.abs(profile.normal.dot(din)) > Math.abs(profile.normal.dot(dout)) ? din : dout;
  if (Math.abs(profile.normal.dot(slide)) < 0.02) return 'The profile lies along the path: draw it across the path.';
  const sections: Vec3[][][] = [loops.map((l) => l.map((p) => p.addScaled(slide, -startPlane.signedDistance(p) / startPlane.normal.dot(slide))))];
  const jointSmooth = [smooth[k]!];
  for (let s = 1; s < n; s++) {
    const i = (k + s) % n;
    const prev = (i - 1 + n) % n;
    const next = carry(sections[s - 1]!, dirs[prev]!, Plane.fromPointNormal(points[i]!, mitre[i]!.normalize()));
    if (!next) return TOO_TIGHT;
    sections.push(next);
    jointSmooth.push(smooth[i]!);
  }
  // The last band runs back to the first section; it must move forward too.
  if (!carry(sections[n - 1]!, dirs[(k - 1 + n) % n]!, startPlane)) return TOO_TIGHT;
  return { sections, closed: true, jointSmooth };
}

/** Cross-sections of the profile revolved around an axis. */
export function revolveSections(profile: Profile, axis: RevolveAxis): Sections | string {
  const dir = axis.dir.normalize();
  const segments = Math.round(axis.segments);
  if (!(segments >= 3 && segments <= 360)) return 'Segments must be between 3 and 360.';
  const angle = axis.angle;
  if (!(Math.abs(angle) > 1e-6) || Math.abs(angle) > Math.PI * 2 + 1e-9) return 'The angle must be between 0 and 360°.';
  const full = Math.abs(Math.abs(angle) - Math.PI * 2) < 1e-6;
  const loops = profile.loops.map((l) => l.points);
  // The profile must stay on one side of the axis (touching it is fine: a cone's tip, a solid's core).
  const radial = (p: Vec3) => {
    const v = p.sub(axis.point);
    return v.sub(dir.scale(v.dot(dir)));
  };
  const side = radial(centroid(loops[0]!));
  if (side.length() <= TOL) return 'The profile is centred on the axis: draw it to one side of the axis.';
  const u = side.normalize();
  if (loops.flat().some((p) => radial(p).dot(u) < -TOL)) return 'The profile crosses the axis: draw it on one side of the axis.';
  // A profile turning in its own plane would make nothing.
  if (Math.abs(profile.normal.dot(dir.cross(u))) < 0.02) return 'The profile lies flat around the axis: draw it in a plane through the axis.';

  const count = full ? segments : segments + 1;
  const sections: Vec3[][][] = [];
  for (let s = 0; s < count; s++) {
    const rot = rotation(axis.point, dir, (angle * s) / segments);
    sections.push(loops.map((l) => l.map(rot)));
  }
  const jointSmooth = sections.map((_, s) => full || (s > 0 && s < count - 1));
  return { sections, closed: full, jointSmooth };
}

/** Joins sections into an outward-facing closed triangle shell. */
export function sweepSolid(profile: Profile, sweep: Sections): SweepSolid {
  const { sections, closed, jointSmooth } = sweep;
  const ns = sections.length;
  const tris: Triangle[] = [];
  const smoothSegments: [Vec3, Vec3][] = [];
  const bands = closed ? ns : ns - 1;
  for (let s = 0; s < bands; s++) {
    const A = sections[s]!;
    const B = sections[(s + 1) % ns]!;
    A.forEach((loop, l) => {
      const m = loop.length;
      for (let j = 0; j < m; j++) {
        const a = loop[j]!;
        const b = loop[(j + 1) % m]!;
        const c = B[l]![(j + 1) % m]!;
        const d = B[l]![j]!;
        tris.push([a, b, c], [a, c, d]);
        if (profile.loops[l]!.smooth[j]) smoothSegments.push([a, d]);
      }
    });
  }
  sections.forEach((sec, s) => {
    if (!jointSmooth[s]) return;
    for (const loop of sec) for (let j = 0; j < loop.length; j++) smoothSegments.push([loop[j]!, loop[(j + 1) % loop.length]!]);
  });
  if (!closed) {
    tris.push(...capTriangles(sections[0]!, true), ...capTriangles(sections[ns - 1]!, false));
  }
  const volume = tris.reduce((sum, [p, q, r]) => sum + p.dot(q.cross(r)) / 6, 0);
  const triangles = volume < 0 ? tris.map(([p, q, r]) => [p, r, q] as Triangle) : tris;
  return { triangles, smoothSegments };
}

/** A planar section as triangles, wound with its outer loop (or against it, `reversed`). */
function capTriangles(section: Vec3[][], reversed: boolean): Triangle[] {
  const normal = newellNormal(section[0]!).normalize();
  const proj = new PlaneProjector(Plane.fromPointNormal(section[0]![0]!, normal));
  const all = section.flat();
  const [outer, ...holes] = section.map((l) => l.map((p) => proj.to2D(p)));
  const idx = triangulate2D(outer!, holes);
  const out: Triangle[] = [];
  for (let i = 0; i < idx.length; i += 3) {
    const a = all[idx[i]!]!;
    let b = all[idx[i + 1]!]!;
    let c = all[idx[i + 2]!]!;
    const facing = b.sub(a).cross(c.sub(a)).dot(normal) >= 0;
    if (facing === reversed) [b, c] = [c, b];
    out.push([a, b, c]);
  }
  return out;
}

/**
 * Builds sweep triangles into a fresh mesh (welded, coplanar triangles merged,
 * smooth edges marked) and checks it is a clean, outward-facing solid. Throws a
 * readable error otherwise.
 */
export function buildSolid(solid: SweepSolid): Mesh {
  const mesh = new Mesh();
  buildFromTriangles(mesh, solid.triangles);
  markSmooth(mesh, solid.smoothSegments);
  const report = analyzeMesh(mesh);
  if (mesh.faces.size === 0 || !isWatertight(report) || mesh.validate().length > 0 || report.volume <= 1e-9) {
    throw new Error('The sweep would not make a clean solid (it folds over or touches itself). Nothing was changed.');
  }
  return mesh;
}

/** Makes the edges along the given segments soft and smooth (where they still exist and join two faces). */
export function markSmooth(mesh: Mesh, segments: readonly (readonly [Vec3, Vec3])[]): void {
  for (const [p, q] of segments) {
    const a = mesh.vertexAt(p);
    const b = mesh.vertexAt(q);
    const e = a && b && a !== b ? mesh.edgeBetween(a, b) : undefined;
    if (e && e.faces.size === 2) {
      e.soft = true;
      e.smooth = true;
    }
  }
}

// ---- The geometry a sweep starts from or merges with ---------------------------------

/** Faces connected to each other through shared edges, as separate groups. */
export function faceComponents(mesh: Mesh): Set<Face>[] {
  const seen = new Set<Face>();
  const out: Set<Face>[] = [];
  for (const start of mesh.faces.values()) {
    if (seen.has(start)) continue;
    const comp = new Set<Face>([start]);
    seen.add(start);
    const queue = [start];
    while (queue.length) {
      const f = queue.pop()!;
      for (const e of mesh.faceEdges(f)) {
        for (const g of e.faces) {
          if (seen.has(g)) continue;
          seen.add(g);
          comp.add(g);
          queue.push(g);
        }
      }
    }
    out.push(comp);
  }
  return out;
}

/** True if the faces form closed, consistently oriented, outward-facing shells (a solid). */
export function isClosedComponent(mesh: Mesh, faces: ReadonlySet<Face>): boolean {
  let volume = 0;
  for (const f of faces) {
    for (const e of mesh.faceEdges(f)) {
      if (e.faces.size !== 2) return false;
      const [a, b] = [...e.faces] as [Face, Face];
      if (!faces.has(a) || !faces.has(b) || edgeDirection(a, e) === edgeDirection(b, e)) return false;
    }
    for (const [a, b, c] of triangulateFace(f)) volume += a.dot(b.cross(c)) / 6;
  }
  return volume > 0;
}

export interface Box {
  min: Vec3;
  max: Vec3;
}

export function boxOf(points: Iterable<Vec3>): Box {
  let min = new Vec3(Infinity, Infinity, Infinity);
  let max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const p of points) {
    min = new Vec3(Math.min(min.x, p.x), Math.min(min.y, p.y), Math.min(min.z, p.z));
    max = new Vec3(Math.max(max.x, p.x), Math.max(max.y, p.y), Math.max(max.z, p.z));
  }
  return { min, max };
}

export function boxesOverlap(a: Box, b: Box, tol = TOL): boolean {
  return a.min.x <= b.max.x + tol && b.min.x <= a.max.x + tol && a.min.y <= b.max.y + tol && b.min.y <= a.max.y + tol && a.min.z <= b.max.z + tol && b.min.z <= a.max.z + tol;
}

/** Ray-parity test: is p inside the closed shell made by these faces? */
export function pointInFaces(p: Vec3, faces: Iterable<Face>): boolean {
  // An irrational-ish direction, so the ray almost never grazes an edge or vertex.
  const d = new Vec3(0.5773, 0.5779, 0.5769).normalize();
  let hits = 0;
  for (const f of faces) {
    for (const [a, b, c] of triangulateFace(f)) {
      const e1 = b.sub(a);
      const e2 = c.sub(a);
      const h = d.cross(e2);
      const det = e1.dot(h);
      if (Math.abs(det) < 1e-12) continue;
      const s = p.sub(a);
      const u = s.dot(h) / det;
      if (u < 0 || u > 1) continue;
      const q = s.cross(e1);
      const v = d.dot(q) / det;
      if (v < 0 || u + v > 1) continue;
      if (e2.dot(q) / det > 0) hits++;
    }
  }
  return hits % 2 === 1;
}

/** A point well inside the face (not on an edge). */
export function faceInteriorPoint(face: Face): Vec3 {
  const proj = new PlaneProjector(face.plane);
  const to2D = (l: readonly Vertex[]) => l.map((v) => proj.to2D(v.pos));
  return proj.to3D(interiorPoint2D(to2D(face.outer), face.holes.map(to2D)));
}
