import { Transform } from './affine';
import { newellNormal, Plane, PlaneProjector, pointInPolygon2D, TOL, Vec3 } from './math';
import { faceContainsPoint, Mesh, type Edge, type Face, type Instance, type Vertex } from './Mesh';
import type { Model } from './Model';
import { selfIntersections } from './intersect';
import { edgeDirection, orientFaces } from './solid';
import { interiorPoint2D, triangulateFace, triangulateFaceVertices } from './triangulate';

// The Solid Inspector: says exactly why a mesh isn't a printable solid, and fixes
// what can be fixed safely. Fixes only change the mesh they're given; callers run
// them inside model.transact so they can be undone.
//
// Vocabulary (shown to the user):
// - open edge: borders one face (a gap). Open edges are traced into holes.
// - tangled edge: shared by 3, 5, … faces (geometry meeting in a T).
// - touching edge: shared by 4, 6, … faces (two bodies touching along an edge).
// - internal face: a face all of whose edges are shared by 3+ faces (a wall inside
//   the solid, e.g. where two boxes were drawn against each other).
// - stray faces: surface pieces that don't belong to the solid: fins sticking out
//   of it, or loose sheets inside or outside it.
// - loose edge: an edge with no face.

/** Default distance for "Weld near vertices" (mm). */
export const DEFAULT_WELD_TOLERANCE = 0.01;

export interface Hole {
  /**
   * Vertices around the gap, in the order a filling face would run. (In an
   * Inspection of a mesh with reversed faces, holes are traced on an oriented copy.)
   */
  loop: Vertex[];
  edges: Edge[];
  /** All on one plane, so a single face can close it. */
  planar: boolean;
  /** The open edges form a proper loop (no branching, no dead end). */
  closed: boolean;
}

export interface Inspection {
  faces: number;
  openEdges: Edge[];
  holes: Hole[];
  tangledEdges: Edge[];
  touchingEdges: Edge[];
  /** Edges between faces that disagree about which side is out. */
  reversedEdges: Edge[];
  /** How many faces "Fix reversed faces" would turn around. */
  reversedFaces: number;
  internalFaces: Face[];
  strayFaces: Face[];
  looseEdges: Edge[];
  /** Faces with (practically) no area, or slivers thinner than TOL. */
  tinyFaces: Face[];
  /** Vertex pairs closer than the weld tolerance (gaps that should be one point). */
  nearVertices: [Vertex, Vertex][];
  /** Pairs of faces that cross each other. */
  selfIntersections: [Face, Face][];
  /** Enclosed volume (mm³), meaningful once the mesh is a closed solid. */
  volume: number;
  /** A closed, consistently oriented solid with nothing in the way (tiny faces / near vertices are only warnings). */
  solid: boolean;
}

export interface InspectOptions {
  weldTolerance?: number;
}

export function inspectMesh(mesh: Mesh, options: InspectOptions = {}): Inspection {
  const weldTolerance = options.weldTolerance ?? DEFAULT_WELD_TOLERANCE;
  const openEdges: Edge[] = [];
  const tangledEdges: Edge[] = [];
  const touchingEdges: Edge[] = [];
  const reversedEdges: Edge[] = [];
  const looseEdges: Edge[] = [];
  for (const e of mesh.edges.values()) {
    const n = e.faces.size;
    if (n === 0) looseEdges.push(e);
    else if (n === 1) openEdges.push(e);
    else if (n % 2 === 1) tangledEdges.push(e);
    else if (n > 2) touchingEdges.push(e);
    else {
      const [f, g] = [...e.faces] as [Face, Face];
      if (edgeDirection(f, e) === edgeDirection(g, e)) reversedEdges.push(e);
    }
  }
  const scratch = new Mesh();
  scratch.load(mesh.toJSON());
  const reversedFaces = reversedEdges.length ? orientFaces(scratch) : 0;
  const internalFaces = findInternalFaces(mesh);
  const strayFaces = findStrayFaces(mesh);
  const tinyFaces = [...mesh.faces.values()].filter(isTinyFace);
  const nearVertices = findNearVertices(mesh, weldTolerance);
  const crossings = selfIntersections(mesh);
  let volume = 0;
  for (const f of mesh.faces.values()) for (const [a, b, c] of triangulateFace(f)) volume += a.dot(b.cross(c)) / 6;
  // Tiny faces and near vertices are warnings: they print, but often hide a gap.
  const solid =
    mesh.faces.size > 0 &&
    openEdges.length + tangledEdges.length + touchingEdges.length + reversedEdges.length + looseEdges.length === 0 &&
    internalFaces.length + strayFaces.length + crossings.length === 0 &&
    volume > 0;
  return {
    faces: mesh.faces.size,
    openEdges,
    // Traced as if the faces already agreed (a reversed face next to a gap would
    // otherwise break its outline into pieces); Fix All orients before closing holes too.
    holes: findHoles(reversedEdges.length ? scratch : mesh),
    tangledEdges,
    touchingEdges,
    reversedEdges,
    reversedFaces,
    internalFaces,
    strayFaces,
    looseEdges,
    tinyFaces,
    nearVertices,
    selfIntersections: crossings,
    volume,
    solid,
  };
}

// ---- Detection -------------------------------------------------------------------

/** Faces whose every edge is shared by three or more faces: walls inside the solid. */
export function findInternalFaces(mesh: Mesh): Face[] {
  return [...mesh.faces.values()].filter((f) => mesh.faceEdges(f).every((e) => e.faces.size >= 3));
}

/** Groups of faces joined across clean (two-face) edges. */
function surfaceComponents(mesh: Mesh): Face[][] {
  const seen = new Set<Face>();
  const out: Face[][] = [];
  for (const start of mesh.faces.values()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const comp = [start];
    for (let i = 0; i < comp.length; i++) {
      for (const e of mesh.faceEdges(comp[i]!)) {
        if (e.faces.size !== 2) continue;
        for (const g of e.faces) {
          if (seen.has(g)) continue;
          seen.add(g);
          comp.push(g);
        }
      }
    }
    out.push(comp);
  }
  return out;
}

/**
 * Surface pieces that aren't part of the solid: open pieces attached to it along
 * tangled edges (fins), and open pieces or flat sheets lying loose next to or inside
 * a closed part. A body with holes but nothing else is left alone (its holes are
 * reported as holes, to be closed, not deleted).
 */
export function findStrayFaces(mesh: Mesh): Face[] {
  const comps = surfaceComponents(mesh);
  const info = comps.map((faces) => {
    let open = false;
    let tangled = false;
    for (const f of faces) {
      for (const e of mesh.faceEdges(f)) {
        if (e.faces.size === 1) open = true;
        else if (e.faces.size >= 3) tangled = true;
      }
    }
    const n = faces[0]!.plane;
    const flat = faces.every((f) => f.plane.coincides(n));
    const area = faces.reduce((a, f) => a + faceArea(f), 0);
    return { faces, open, tangled, flat, area, internal: faces.every((f) => mesh.faceEdges(f).every((e) => e.faces.size >= 3)) };
  });
  const closedExists = info.some((c) => !c.open && !c.internal);
  const solidPiece = info.some((c) => !c.flat && !c.internal);
  // Without a closed part, the biggest piece is the body itself (with holes), never stray.
  let main: (typeof info)[number] | undefined;
  if (!closedExists) {
    for (const c of info) {
      if (c.internal || (c.flat && solidPiece)) continue;
      if (!main || c.area > main.area) main = c;
    }
  }
  const out: Face[] = [];
  for (const c of info) {
    if (c.internal || !c.open || c === main) continue;
    if (c.tangled || closedExists || (c.flat && solidPiece)) out.push(...c.faces);
  }
  return out;
}

function faceArea(f: Face): number {
  let a = 0;
  for (const [p, q, r] of triangulateFace(f)) a += q.sub(p).cross(r.sub(p)).length() / 2;
  return a;
}

/** No area to speak of, or a sliver thinner than TOL. */
export function isTinyFace(f: Face): boolean {
  const area = faceArea(f);
  if (area <= TOL * TOL) return true;
  let perimeter = 0;
  for (let i = 0; i < f.outer.length; i++) perimeter += f.outer[i]!.pos.distanceTo(f.outer[(i + 1) % f.outer.length]!.pos);
  return (2 * area) / perimeter < TOL;
}

/** Pairs of distinct vertices within `tolerance` of each other. */
export function findNearVertices(mesh: Mesh, tolerance: number): [Vertex, Vertex][] {
  const cell = Math.max(tolerance, TOL);
  const grid = new Map<string, Vertex[]>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const out: [Vertex, Vertex][] = [];
  for (const v of mesh.vertices.values()) {
    const cx = Math.floor(v.pos.x / cell);
    const cy = Math.floor(v.pos.y / cell);
    const cz = Math.floor(v.pos.z / cell);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          for (const u of grid.get(key(cx + dx, cy + dy, cz + dz)) ?? []) if (u.pos.distanceTo(v.pos) <= tolerance) out.push([u, v]);
        }
    const k = key(cx, cy, cz);
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(v);
  }
  return out;
}

/**
 * Open edges traced into loops. Each loop runs the way a face closing the gap
 * would (opposite to the faces along it), so the filled face points outward.
 */
export function findHoles(mesh: Mesh): Hole[] {
  type Half = { from: Vertex; to: Vertex; edge: Edge };
  const out = new Map<Vertex, Half[]>();
  const halves: Half[] = [];
  for (const e of mesh.edges.values()) {
    if (e.faces.size !== 1) continue;
    const f = [...e.faces][0]!;
    const h: Half = edgeDirection(f, e) === 1 ? { from: e.v1, to: e.v0, edge: e } : { from: e.v0, to: e.v1, edge: e };
    halves.push(h);
    (out.get(h.from) ?? out.set(h.from, []).get(h.from)!).push(h);
  }
  const used = new Set<Half>();
  const holes: Hole[] = [];
  for (const h0 of halves) {
    if (used.has(h0)) continue;
    used.add(h0);
    const loop = [h0.from];
    const edges = [h0.edge];
    let cur = h0.to;
    let closed = true;
    while (cur !== h0.from) {
      const next = (out.get(cur) ?? []).find((h) => !used.has(h));
      if (!next) {
        closed = false;
        break;
      }
      used.add(next);
      loop.push(cur);
      edges.push(next.edge);
      cur = next.to;
    }
    if (closed && new Set(loop).size !== loop.length) closed = false; // figure-eight through a pinch point
    holes.push({ loop, edges, closed, planar: closed && loop.length >= 3 && loopPlane(loop) !== null });
  }
  return holes;
}

/** The plane of a loop if all its points lie on it (within TOL). */
function loopPlane(loop: readonly Vertex[]): Plane | null {
  const pts = loop.map((v) => v.pos);
  const n = newellNormal(pts);
  if (n.length() < TOL * TOL) return null;
  const centroid = pts.reduce((a, p) => a.add(p), new Vec3()).scale(1 / pts.length);
  const plane = Plane.fromPointNormal(centroid, n);
  return pts.every((p) => plane.contains(p)) ? plane : null;
}

// ---- Fixes ---------------------------------------------------------------------

export function deleteLooseEdges(mesh: Mesh): number {
  let n = 0;
  for (const e of [...mesh.edges.values()]) {
    if (mesh.edges.has(e.id) && e.faces.size === 0) {
      mesh.removeEdge(e);
      n++;
    }
  }
  return n;
}

/** Removes internal faces (re-checking each, so one of two duplicate faces stays). */
export function deleteInternalFaces(mesh: Mesh): number {
  let n = 0;
  for (const f of findInternalFaces(mesh)) {
    if (!mesh.faces.has(f.id) || !mesh.faceEdges(f).every((e) => e.faces.size >= 3)) continue;
    mesh.removeFace(f);
    n++;
  }
  if (n) dropFacelessEdges(mesh);
  return n;
}

export function deleteStrayFaces(mesh: Mesh): number {
  const stray = findStrayFaces(mesh);
  for (const f of stray) mesh.removeFace(f);
  if (stray.length) dropFacelessEdges(mesh);
  return stray.length;
}

/** Edges left without faces by a fix (not ones the user drew loose: those are counted separately). */
function dropFacelessEdges(mesh: Mesh): void {
  for (const e of [...mesh.edges.values()]) if (mesh.edges.has(e.id) && e.faces.size === 0) mesh.removeEdge(e);
}

/**
 * Welds vertices closer than `tolerance` into one. Faces bent out of their plane by
 * the move are split into triangles (with soft diagonals) so every face stays flat.
 * Returns the number of vertices removed.
 */
export function weldNearVertices(mesh: Mesh, tolerance = DEFAULT_WELD_TOLERANCE): number {
  let welded = 0;
  const touched = new Set<Vertex>();
  for (;;) {
    const pairs = findNearVertices(mesh, tolerance).filter(([a, b]) => mesh.vertices.has(a.id) && mesh.vertices.has(b.id));
    if (pairs.length === 0) break;
    const gone = new Set<Vertex>();
    for (const [into, v] of pairs) {
      if (gone.has(into) || gone.has(v)) continue;
      mesh.weldVertex(v, into);
      gone.add(v);
      touched.add(into);
      welded++;
    }
  }
  const faces = new Set<Face>();
  for (const v of touched) if (mesh.vertices.has(v.id)) for (const e of v.edges) for (const f of e.faces) faces.add(f);
  for (const f of faces) flattenFace(mesh, f);
  return welded;
}

/** Re-derives a face's normal; a face no longer flat becomes triangles, one with no area goes. */
function flattenFace(mesh: Mesh, f: Face): void {
  if (!mesh.faces.has(f.id)) return;
  const was = f.normal;
  if (!mesh.updateFaceNormal(f)) {
    mesh.removeFace(f);
    return;
  }
  if (f.normal.dot(was) < 0) mesh.reverseFace(f); // keep the side it faced
  if (mesh.isPlanar(f)) return;
  const tris = triangulateFaceVertices(f);
  const before = new Set(mesh.edges.values());
  mesh.removeFace(f);
  for (const t of tris) {
    const n = newellNormal(t.map((v) => v.pos));
    if (n.length() < TOL * TOL) continue;
    mesh.addFace(t, [], n.dot(f.normal) >= 0 ? n : n.negate()).material = f.material;
  }
  for (const e of mesh.edges.values()) {
    if (!before.has(e)) {
      e.soft = true;
      e.smooth = true;
    }
  }
}

export interface FillResult {
  filled: number;
  /** Holes that couldn't be closed with flat faces (not flat, or not a clean loop). */
  skipped: number;
}

/**
 * Closes holes whose edges form a clean, flat loop with a face (holes inside holes
 * in the same plane become the face's holes). The new face faces outward, agreeing
 * with the faces around it. Gaps that aren't flat are left and counted.
 */
export function fillPlanarHoles(mesh: Mesh): FillResult {
  const holes = findHoles(mesh);
  let skipped = 0;
  type Ring = { loop: Vertex[]; plane: Plane; normal: Vec3; area: number };
  const rings: Ring[] = [];
  for (const h of holes) {
    const plane = h.closed ? loopPlane(h.loop) : null;
    if (!plane) {
      skipped++;
      continue;
    }
    const n = newellNormal(h.loop.map((v) => v.pos));
    rings.push({ loop: h.loop, plane, normal: n.normalize(), area: n.length() / 2 });
  }
  // Nest rings sharing a plane: a ring inside another (facing the other way) is its hole.
  rings.sort((a, b) => b.area - a.area);
  const parent = new Map<Ring, Ring>();
  for (let i = 0; i < rings.length; i++) {
    const r = rings[i]!;
    const proj = new PlaneProjector(r.plane);
    for (let j = i - 1; j >= 0; j--) {
      const o = rings[j]!;
      if (!o.plane.coincides(r.plane) || o.normal.dot(r.normal) > 0) continue;
      const probe = proj.to2D(r.loop[0]!.pos);
      if (pointInPolygon2D(probe, o.loop.map((v) => proj.to2D(v.pos)))) {
        parent.set(r, o);
        break;
      }
    }
  }
  const depth = (r: Ring): number => (parent.has(r) ? depth(parent.get(r)!) + 1 : 0);
  let filled = 0;
  for (const r of rings) {
    if (depth(r) % 2 === 1) continue; // a hole of its parent's face
    const holeRings = rings.filter((x) => parent.get(x) === r);
    if (overlapsNeighbour(mesh, r, holeRings)) {
      skipped += 1 + holeRings.length;
      continue;
    }
    try {
      mesh.addFace(r.loop, holeRings.map((h) => h.loop), r.normal);
      filled += 1 + holeRings.length;
    } catch {
      skipped += 1 + holeRings.length;
    }
  }
  return { filled, skipped };
}

/** True if the face that would close this hole lies on top of a face next to it (e.g. a lone sheet's own outline). */
function overlapsNeighbour(mesh: Mesh, ring: { loop: Vertex[]; plane: Plane }, holes: { loop: Vertex[] }[]): boolean {
  const proj = new PlaneProjector(ring.plane);
  const p2 = interiorPoint2D(
    ring.loop.map((v) => proj.to2D(v.pos)),
    holes.map((h) => h.loop.map((v) => proj.to2D(v.pos))),
  );
  const p = proj.to3D(p2);
  for (let i = 0; i < ring.loop.length; i++) {
    const e = mesh.edgeBetween(ring.loop[i]!, ring.loop[(i + 1) % ring.loop.length]!);
    for (const f of e?.faces ?? []) if (f.plane.coincides(ring.plane) && faceContainsPoint(f, p)) return true;
  }
  return false;
}

export interface FixReport {
  looseEdges: number;
  internalFaces: number;
  strayFaces: number;
  welded: number;
  holesFilled: number;
  holesSkipped: number;
  flipped: number;
}

/**
 * Every safe fix, in an order where each helps the next: loose edges, internal
 * faces, stray faces, weld near vertices, turn faces to agree, close flat holes,
 * and turn a closed shell that is inside out. Inspect again afterwards to see what is left.
 */
export function fixAll(mesh: Mesh, options: InspectOptions = {}): FixReport {
  const looseEdges = deleteLooseEdges(mesh);
  const internalFaces = deleteInternalFaces(mesh);
  const strayFaces = deleteStrayFaces(mesh);
  const welded = weldNearVertices(mesh, options.weldTolerance ?? DEFAULT_WELD_TOLERANCE);
  // Orient first: hole outlines are traced from the faces around them, so those must agree.
  let flipped = orientFaces(mesh);
  const fill = fillPlanarHoles(mesh);
  // Once closed, a shell that came out inside out is turned as a whole.
  if (fill.filled) flipped += orientFaces(mesh);
  return { looseEdges, internalFaces, strayFaces, welded, holesFilled: fill.filled, holesSkipped: fill.skipped, flipped };
}

// ---- Printability ----------------------------------------------------------------

export interface WallEstimate {
  /** Thinnest wall found (mm). */
  thickness: number;
  /** Where it was measured (world coordinates). */
  from: Vec3;
  to: Vec3;
}

/** Above this many triangles the brute-force estimate would be slow; it's skipped. */
const WALL_TRIANGLE_LIMIT = 20000;

/**
 * Rough minimum wall thickness of a closed, outward-facing solid: from sample
 * points on each face, the distance straight inward to where the ray leaves the
 * material again. Thin spots between samples can be missed; it's an estimate.
 */
export function estimateMinWall(mesh: Mesh, toWorld: Transform = Transform.IDENTITY): WallEstimate | null {
  const flip = toWorld.determinant() < 0;
  const tris: { a: Vec3; b: Vec3; c: Vec3; n: Vec3; face: Face }[] = [];
  for (const f of mesh.faces.values()) {
    for (const t of triangulateFace(f)) {
      const [a, b, c] = t.map((p) => toWorld.apply(p)) as [Vec3, Vec3, Vec3];
      let n = b.sub(a).cross(c.sub(a));
      if (n.length() < TOL * TOL) continue;
      n = n.normalize();
      tris.push({ a, b, c, n: flip ? n.negate() : n, face: f });
    }
  }
  if (tris.length === 0 || tris.length > WALL_TRIANGLE_LIMIT) return null;
  let best: WallEstimate | null = null;
  for (const t of tris) {
    const origin = t.a.add(t.b).add(t.c).scale(1 / 3);
    const dir = t.n.negate();
    for (const u of tris) {
      if (u.face === t.face || u.n.dot(dir) <= 1e-9) continue; // only where the ray leaves the material
      const d = rayTriangle(origin, dir, u.a, u.b, u.c);
      if (d !== null && d > TOL && (!best || d < best.thickness)) best = { thickness: d, from: origin, to: origin.addScaled(dir, d) };
    }
  }
  return best;
}

/** Möller–Trumbore: distance along the ray to the triangle, or null. */
function rayTriangle(o: Vec3, d: Vec3, a: Vec3, b: Vec3, c: Vec3): number | null {
  const e1 = b.sub(a);
  const e2 = c.sub(a);
  const p = d.cross(e2);
  const det = e1.dot(p);
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  const s = o.sub(a);
  const u = s.dot(p) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const q = s.cross(e1);
  const v = d.dot(q) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  return e2.dot(q) * inv;
}

// ---- Bodies in a model -----------------------------------------------------------

/** One mesh of a group/component body (its own, or a nested group's), with its transform to world space. */
export interface BodyMesh {
  mesh: Mesh;
  name: string;
  toWorld: Transform;
}

/** The meshes making up a group/component of the active mesh, nested ones included. */
export function bodyMeshes(model: Model, inst: Instance): BodyMesh[] {
  const depth = model.editPath.length;
  const out: BodyMesh[] = [];
  const seen = new Set<Mesh>();
  model.traverse((mesh, toWorld, path) => {
    if (path.length <= depth || path[depth]!.id !== inst.id || seen.has(mesh)) return;
    if (!model.editPath.every((id, i) => path[i]!.id === id)) return;
    seen.add(mesh);
    const def = model.definitions.get(path[path.length - 1]!.definition);
    out.push({ mesh, name: def?.name ?? 'Group', toWorld });
  });
  return out;
}
