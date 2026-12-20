import { Transform } from './affine';
import { newellNormal, Plane, PlaneProjector, TOL, Vec3, type Vec2 } from './math';
import type { Edge, Face, Instance, Mesh } from './Mesh';
import type { Model } from './Model';
import { insertSegment, rebuildPlane } from './ops';

// Where faces cross: the line segments along which two planar faces (with holes)
// intersect, and Intersect Faces, which cuts those segments into the geometry as
// edges so faces split along them (SketchUp's Edit > Intersect Faces).
//
// Faces are compared in world space, so faces of different groups can be
// intersected; the edges are then written back into each mesh in its own
// coordinates. Coplanar faces are not intersected (their outlines don't cross in a
// line), as is the case for most of SketchUp's uses of this command too.

/** A face's outline in world coordinates. */
export interface FacePolygon {
  face: Face;
  outer: Vec3[];
  holes: Vec3[][];
  plane: Plane;
  min: Vec3;
  max: Vec3;
}

export function facePolygon(face: Face, toWorld: Transform = Transform.IDENTITY): FacePolygon {
  const map = (loop: readonly { pos: Vec3 }[]) => loop.map((v) => toWorld.apply(v.pos));
  const outer = map(face.outer);
  const holes = face.holes.map(map);
  // From the transformed outline (a non-uniform scale doesn't carry normals over directly).
  // Which side is the front doesn't matter here, only the plane.
  const n = newellNormal(outer);
  const plane = Plane.fromPointNormal(outer[0]!, n.lengthSq() > 0 ? n : toWorld.applyDir(face.normal));
  let min = new Vec3(Infinity, Infinity, Infinity);
  let max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const p of outer) {
    min = new Vec3(Math.min(min.x, p.x), Math.min(min.y, p.y), Math.min(min.z, p.z));
    max = new Vec3(Math.max(max.x, p.x), Math.max(max.y, p.y), Math.max(max.z, p.z));
  }
  return { face, outer, holes, plane, min, max };
}

/** Line where two planes meet (point + unit direction), or null if they're parallel. */
export function planeLine(a: Plane, b: Plane): { o: Vec3; d: Vec3 } | null {
  const dir = a.normal.cross(b.normal);
  const len2 = dir.lengthSq();
  if (len2 < 1e-12) return null;
  // x = (h1 (n2 × dir) + h2 (dir × n1)) / |dir|², the point of the line nearest the origin.
  const o = b.normal.cross(dir).scale(a.d).add(dir.cross(a.normal).scale(b.d)).scale(1 / len2);
  return { o, d: dir.scale(1 / Math.sqrt(len2)) };
}

/**
 * Parameter intervals [t0, t1] of the line o + t·d (lying in the polygon's plane)
 * that are inside the polygon, boundary included. Even-odd over all loops, so
 * holes are excluded. Points within TOL of the line count as on it; the union of
 * the two ways of breaking such ties keeps segments that run exactly along an
 * outline (e.g. where a box stands on a plate).
 */
export function lineIntervals(poly: FacePolygon, o: Vec3, d: Vec3): [number, number][] {
  const proj = new PlaneProjector(poly.plane);
  const o2 = proj.to2D(o);
  const p2 = proj.to2D(o.add(d));
  const d2 = { x: p2.x - o2.x, y: p2.y - o2.y };
  const dd = d2.x * d2.x + d2.y * d2.y;
  if (dd < 1e-18) return [];
  const loops = [poly.outer, ...poly.holes].map((l) => l.map((p) => proj.to2D(p)));
  const scale = Math.sqrt(dd);
  const side = (p: Vec2) => {
    const s = (d2.x * (p.y - o2.y) - d2.y * (p.x - o2.x)) / scale;
    return Math.abs(s) <= TOL ? 0 : s;
  };
  const param = (p: Vec2) => ((p.x - o2.x) * d2.x + (p.y - o2.y) * d2.y) / dd;

  const sweep = (zeroPositive: boolean): [number, number][] => {
    const ts: number[] = [];
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        const sa = side(a);
        const sb = side(b);
        const pa = sa > 0 || (sa === 0 && zeroPositive);
        const pb = sb > 0 || (sb === 0 && zeroPositive);
        if (pa === pb) continue;
        const u = sa === sb ? 0 : sa / (sa - sb);
        ts.push(param({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u }));
      }
    }
    ts.sort((x, y) => x - y);
    const out: [number, number][] = [];
    for (let i = 0; i + 1 < ts.length; i += 2) out.push([ts[i]!, ts[i + 1]!]);
    return out;
  };
  return mergeIntervals([...sweep(false), ...sweep(true)]);
}

function mergeIntervals(list: [number, number][]): [number, number][] {
  list.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of list) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + TOL) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Segments (longer than TOL) where two faces cross or touch along a line. */
export function polygonIntersections(f: FacePolygon, g: FacePolygon): [Vec3, Vec3][] {
  if (!boxesOverlap(f, g)) return [];
  const line = planeLine(f.plane, g.plane);
  if (!line) return [];
  const a = lineIntervals(f, line.o, line.d);
  if (a.length === 0) return [];
  const b = lineIntervals(g, line.o, line.d);
  const out: [Vec3, Vec3][] = [];
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const t0 = Math.max(a0, b0);
      const t1 = Math.min(a1, b1);
      if (t1 - t0 > TOL) out.push([line.o.addScaled(line.d, t0), line.o.addScaled(line.d, t1)]);
    }
  }
  return out;
}

function boxesOverlap(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): boolean {
  return (
    a.min.x <= b.max.x + TOL && b.min.x <= a.max.x + TOL &&
    a.min.y <= b.max.y + TOL && b.min.y <= a.max.y + TOL &&
    a.min.z <= b.max.z + TOL && b.min.z <= a.max.z + TOL
  ); // prettier-ignore
}

/** Pairs (i < j) of items whose bounding boxes overlap, by a sweep along x. */
export function overlappingPairs<T extends { min: Vec3; max: Vec3 }>(items: readonly T[]): [number, number][] {
  const order = items.map((_, i) => i).sort((i, j) => items[i]!.min.x - items[j]!.min.x);
  const out: [number, number][] = [];
  const active: number[] = [];
  for (const i of order) {
    const it = items[i]!;
    for (let k = active.length - 1; k >= 0; k--) {
      if (items[active[k]!]!.max.x < it.min.x - TOL) active.splice(k, 1);
    }
    for (const j of active) if (boxesOverlap(it, items[j]!)) out.push(i < j ? [i, j] : [j, i]);
    active.push(i);
  }
  return out;
}

/**
 * Pairs of faces of one mesh that cross each other (self-intersections): faces that
 * share no vertex but meet along a line longer than TOL.
 */
export function selfIntersections(mesh: Mesh): [Face, Face][] {
  const polys = [...mesh.faces.values()].map((f) => facePolygon(f));
  const out: [Face, Face][] = [];
  for (const [i, j] of overlappingPairs(polys)) {
    const f = polys[i]!.face;
    const g = polys[j]!.face;
    const fv = new Set(f.vertices);
    if (g.vertices.some((v) => fv.has(v))) continue;
    if (polygonIntersections(polys[i]!, polys[j]!).length > 0) out.push([f, g]);
  }
  return out;
}

// ---- Intersect Faces -----------------------------------------------------------

export type IntersectMode = 'model' | 'selection' | 'context';

export interface IntersectSelection {
  /** Selected faces of the active mesh. */
  faces: readonly Face[];
  /** Selected groups/components of the active mesh. */
  instances: readonly Instance[];
}

export interface IntersectResult {
  /** Edges added, over all meshes. */
  edges: number;
  /** Meshes that got new edges. */
  meshes: number;
}

interface Item extends FacePolygon {
  mesh: Mesh;
  toWorld: Transform;
  /** In the selection. */
  selected: boolean;
  /** Loose geometry of the active mesh (the current context). */
  context: boolean;
  /** Edges cut into this face are written into its mesh. */
  writable: boolean;
}

/**
 * Intersect Faces, as in SketchUp: With Model intersects the selection with
 * everything (selection included), With Selection only the selected things with
 * each other, With Context the selection with the loose geometry around it.
 *
 * Where the new edges go: into the current context (the active mesh), like
 * SketchUp, and also into each selected group/component, so both sides of a cut
 * can be split apart afterwards. Groups that aren't selected are only used as
 * cutters and aren't changed. Run it inside model.transact with scope 'all'.
 */
export function intersectFaces(model: Model, mode: IntersectMode, sel: IntersectSelection): IntersectResult {
  const active = model.active;
  const depth = model.editPath.length;
  const selFaces = new Set(sel.faces);
  const selInstances = new Set(sel.instances.map((i) => i.id));

  const items: Item[] = [];
  model.traverse((mesh, toWorld, path) => {
    const inContext = path.length >= depth && model.editPath.every((id, i) => path[i]!.id === id);
    const isActive = mesh === active;
    const underSelected = inContext && path.length > depth && selInstances.has(path[depth]!.id);
    for (const f of mesh.faces.values()) {
      const selected = (isActive && selFaces.has(f)) || underSelected;
      items.push({
        ...facePolygon(f, toWorld),
        mesh,
        toWorld,
        selected,
        context: isActive,
        writable: isActive || underSelected,
      });
    }
  });

  const wanted = (a: Item, b: Item) => {
    if (!a.selected && !b.selected) return false;
    if (mode === 'model') return true;
    if (mode === 'selection') return a.selected && b.selected;
    // context: the selection against itself and the active mesh's loose geometry
    return (a.selected || a.context) && (b.selected || b.context);
  };

  const segments = new Map<Mesh, { toLocal: Transform; segs: [Vec3, Vec3][] }>();
  const add = (it: Item, seg: [Vec3, Vec3]) => {
    if (!it.writable) return;
    let entry = segments.get(it.mesh);
    if (!entry) segments.set(it.mesh, (entry = { toLocal: it.toWorld.inverse(), segs: [] }));
    entry.segs.push([entry.toLocal.apply(seg[0]), entry.toLocal.apply(seg[1])]);
  };
  for (const [i, j] of overlappingPairs(items)) {
    const a = items[i]!;
    const b = items[j]!;
    if (!wanted(a, b) || (!a.writable && !b.writable)) continue;
    // Neighbouring faces of one mesh only meet along their shared edge.
    if (a.mesh === b.mesh && a.face.vertices.some((v) => b.face.vertices.includes(v))) continue;
    for (const seg of polygonIntersections(a, b)) {
      add(a, seg);
      if (b.mesh !== a.mesh || !a.writable) add(b, seg);
    }
  }

  let edgeCount = 0;
  for (const [mesh, { segs }] of segments) {
    const before = mesh.edges.size;
    cutSegments(mesh, segs);
    edgeCount += Math.max(0, mesh.edges.size - before);
  }
  return { edges: edgeCount, meshes: segments.size };
}

/**
 * Inserts segments lying on faces of `mesh` as edges and splits those faces along
 * them. Unlike drawing, no new faces are made in empty regions (a loop of cuts
 * around a body doesn't get a cross-section face).
 */
export function cutSegments(mesh: Mesh, segs: readonly (readonly [Vec3, Vec3])[]): Edge[] {
  const edges: Edge[] = [];
  for (const [p, q] of segs) edges.push(...insertSegment(mesh, p, q));
  const planes: Plane[] = [];
  for (const e of edges) {
    if (!mesh.edges.has(e.id)) continue;
    for (const f of mesh.faces.values()) {
      const plane = f.plane;
      if (!plane.contains(e.v0.pos) || !plane.contains(e.v1.pos)) continue;
      if (!planes.some((p) => p.coincides(plane))) planes.push(plane);
    }
  }
  for (const plane of planes) rebuildPlane(mesh, plane);
  // Edges that ended up inside no face (cuts across a hole) stay, as loose edges do in SketchUp.
  return edges.filter((e) => mesh.edges.has(e.id));
}
