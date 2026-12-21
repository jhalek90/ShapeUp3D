import {
  boxesOverlap,
  boxOf,
  buildSolid,
  faceComponents,
  faceInteriorPoint,
  isClosedComponent,
  markSmooth,
  pathFromEdges,
  pathFromFace,
  pointInFaces,
  profileFromFace,
  revolveSections,
  sweepSections,
  sweepSolid,
  type Sections,
} from '../core/followme';
import { buildFromTriangles } from '../core/importMesh';
import { capturePaint, paintTriangles } from '../core/paintTransfer';
import { TOL, Vec3 } from '../core/math';
import { Mesh, type Edge, type Face, type Vertex } from '../core/Mesh';
import { analyzeMesh, isWatertight } from '../core/solid';
import { copyGeometry } from '../core/transform';
import { booleanMeshTriangles } from './booleans';
import type { ManifoldToplevel } from './manifold';

// Follow Me as a model operation: builds the sweep (core/followme.ts) and puts it
// into the active mesh.
// - A profile that is a face of a solid (drawn on the side of a box) merges with
//   that solid when the sweep goes outward, and cuts it when the sweep goes inward
//   (like Push/Pull).
// - A loose profile makes a new solid. If the sweep overlaps solids in the same
//   context, it merges with them, or cuts them when the profile starts inside the
//   material (a groove profile drawn into the side of a cylinder). Ctrl in the tool
//   forces Add or Cut.
// Merging and cutting run in the Manifold kernel, so the result is always a clean
// solid; the merged body comes back through the STL-import path (faceted curves
// stay soft and smooth, curve ids are not kept). The profile face is used up; the
// path's loose edges stay.

/** What the profile is swept along. Ids, so it survives live previews (which reload the mesh). */
export type FollowMePath =
  | { kind: 'edges'; edgeIds: number[] }
  | { kind: 'face'; faceId: number }
  | { kind: 'axis'; point: Vec3; dir: Vec3; angle: number; segments: number };

/** auto: merge or cut as described above; add / cut force one. */
export type FollowMeMode = 'auto' | 'add' | 'cut';

export interface FollowMeResult {
  action: 'added' | 'merged' | 'cut';
  /** Volume of the swept solid itself (mm³). */
  sweepVolume: number;
}

/** Distance the cutter starts outside the face it is cut from, so the cut never leaves a skin. */
const CUT_LEAD = 0.05;

/** Builds the sections for a Follow Me request; throws a readable error if it can't be done. */
export function followMeSections(mesh: Mesh, profileFace: Face, path: FollowMePath): Sections {
  const profile = profileFromFace(mesh, profileFace);
  let sections: Sections | string;
  if (path.kind === 'axis') {
    sections = revolveSections(profile, path);
  } else if (path.kind === 'face') {
    const f = mesh.faces.get(path.faceId);
    if (!f) throw new Error('The path face is gone.');
    if (f === profileFace) throw new Error("The profile can't follow its own outline: pick another face's edge or perimeter.");
    sections = sweepSections(profile, pathFromFace(mesh, f));
  } else {
    const own = new Set(mesh.faceEdges(profileFace));
    const edges = path.edgeIds.map((id) => mesh.edges.get(id)).filter((e): e is Edge => !!e && !own.has(e));
    if (edges.length === 0) throw new Error('Pick a path: edges that are not part of the profile.');
    const p = pathFromEdges(mesh, edges);
    sections = typeof p === 'string' ? p : sweepSections(profile, p);
  }
  if (typeof sections === 'string') throw new Error(sections);
  return sections;
}

/**
 * Sweeps the face `profileFaceId` along `path` in `mesh` (run inside model.transact).
 * `api` is needed when the sweep merges with or cuts a solid; without it that throws.
 */
export function followMe(api: ManifoldToplevel | null, mesh: Mesh, profileFaceId: number, path: FollowMePath, mode: FollowMeMode = 'auto'): FollowMeResult {
  const face = mesh.faces.get(profileFaceId);
  if (!face) throw new Error('The profile face is gone.');
  const sections = followMeSections(mesh, face, path);
  const profile = profileFromFace(mesh, face);
  const solid = sweepSolid(profile, sections);
  const sweep = buildSolid(solid);
  const sweepVolume = analyzeMesh(sweep).volume;

  // Which way the sweep leaves the profile: from the first section toward the second.
  const s0 = sections.sections[0]!.flat();
  const s1 = sections.sections[1]!.flat();
  const lead = s1.reduce((a, p, i) => a.add(p.sub(s0[i]!)), new Vec3()).normalize();

  const components = faceComponents(mesh);
  const own = components.find((c) => c.has(face))!;
  const ownSolid = own.size > 1 && isClosedComponent(mesh, own);
  let targets: Set<Face>[];
  let action: FollowMeResult['action'];
  const probe = faceInteriorPoint(face);
  if (ownSolid) {
    targets = [own];
    const inward = pointInFaces(probe.addScaled(lead, Math.min(0.01, minStep(s0, s1) / 4)), own);
    action = mode === 'cut' || (mode === 'auto' && inward) ? 'cut' : 'merged';
  } else {
    const box = boxOf([...sweep.vertices.values()].map((v) => v.pos));
    const candidates = components.filter((c) => c !== own && isClosedComponent(mesh, c) && boxesOverlap(boxOf([...c].flatMap((f) => f.vertices.map((v) => v.pos))), box));
    targets = api ? candidates.filter((c) => overlaps(api, mesh, c, sweep)) : candidates;
    if (mode === 'cut') action = 'cut';
    else if (mode === 'add') action = targets.length ? 'merged' : 'added';
    else action = targets.some((c) => pointInFaces(probe, c)) ? 'cut' : targets.length ? 'merged' : 'added';
    if (action === 'cut' && targets.length === 0) throw new Error('Nothing to cut: the sweep does not overlap a solid here.');
  }

  const hadFaces = new Set([...mesh.edges.values()].filter((e) => e.faces.size > 0).map((e) => e.id));
  // The path's own loose face (the disc inside a circle drawn as the lathe path) would lie
  // across the result, so it is used up too. Faces of solids are never removed here.
  for (const f of pathFaces(mesh, path)) {
    const comp = components.find((c) => c.has(f));
    if (f !== face && comp && !isClosedComponent(mesh, comp)) mesh.removeFace(f);
  }
  if (action === 'added') {
    mesh.removeFace(face);
    // A new sweep takes the profile face's colour.
    if (face.material) for (const f of sweep.faces.values()) f.material = face.material;
    copyGeometry(sweep, sweep.faces.values(), [], (p) => p, mesh);
  } else {
    if (!api) throw new Error('The solid modeling engine is not loaded yet.');
    // A cutter starting on the solid's own face starts a little outside it instead, so no skin is left.
    let cutter = sweep;
    if (action === 'cut' && ownSolid && !sections.closed) {
      const back = sections.sections[0]!.map((l) => l.map((p) => p.addScaled(lead, -CUT_LEAD)));
      cutter = buildSolid(sweepSolid(profile, { ...sections, sections: [back, ...sections.sections], jointSmooth: [false, ...sections.jointSmooth] }));
    }
    const bodies = targets.map((c) => {
      const m = new Mesh();
      copyGeometry(mesh, c, [], (p) => p, m);
      return m;
    });
    const tris = booleanMeshTriangles(api, action === 'cut' ? 'subtract' : 'union', bodies, cutter);
    const result = new Mesh();
    if (tris.length) {
      // Colours: the solid's faces keep theirs; the sweep's new faces take the profile
      // face's colour if it has one, else their neighbours'.
      const paint = [...bodies.flatMap((m) => capturePaint(m.faces.values())), ...capturePaint(cutter.faces.values(), { inherited: face.material, weak: true })];
      buildFromTriangles(result, tris, 1, paintTriangles(tris, paint));
      markSmooth(result, solid.smoothSegments);
      for (const m of bodies) keepSmooth(result, m);
      const check = analyzeMesh(result);
      if (!isWatertight(check) || result.validate().length > 0) {
        throw new Error(`The result couldn't be rebuilt as a clean solid (details finer than ${TOL} mm?). Nothing was changed.`);
      }
    }
    for (const c of targets) for (const f of c) mesh.removeFace(f);
    if (mesh.faces.has(face.id)) mesh.removeFace(face);
    copyGeometry(result, result.faces.values(), [], (p) => p, mesh);
  }

  // Edges that bounded faces before and now bound nothing (the profile's outline, the
  // replaced solid's edges) go; loose lines the user drew (e.g. the path) stay.
  const keep = new Set(path.kind === 'edges' ? path.edgeIds : []);
  const ends = new Set<Vertex>();
  for (const e of [...mesh.edges.values()]) {
    if (e.faces.size > 0 || !hadFaces.has(e.id) || keep.has(e.id)) continue;
    ends.add(e.v0);
    ends.add(e.v1);
    mesh.removeEdge(e);
  }
  for (const v of ends) if (mesh.vertices.has(v.id)) mesh.healVertex(v);
  return { action, sweepVolume };
}

/** Faces bounded entirely by the path's edges (or the path face itself). */
function pathFaces(mesh: Mesh, path: FollowMePath): Face[] {
  if (path.kind === 'face') {
    const f = mesh.faces.get(path.faceId);
    return f ? [f] : [];
  }
  if (path.kind !== 'edges') return [];
  const ids = new Set(path.edgeIds);
  const out = new Set<Face>();
  for (const id of ids) {
    const e = mesh.edges.get(id);
    if (!e) continue;
    for (const f of e.faces) if (mesh.faceEdges(f).every((x) => ids.has(x.id))) out.add(f);
  }
  return [...out];
}

function minStep(a: readonly Vec3[], b: readonly Vec3[]): number {
  return a.reduce((m, p, i) => Math.min(m, p.distanceTo(b[i]!)), Infinity);
}

/** True if the sweep and the component share some volume. */
function overlaps(api: ManifoldToplevel, mesh: Mesh, comp: ReadonlySet<Face>, sweep: Mesh): boolean {
  const m = new Mesh();
  copyGeometry(mesh, comp, [], (p) => p, m);
  const tris = booleanMeshTriangles(api, 'intersect', [m], sweep);
  const volume = tris.reduce((s, [p, q, r]) => s + p.dot(q.cross(r)) / 6, 0);
  return volume > 1e-6;
}

/** Edges that were smooth on the original body stay smooth on the rebuilt one where they survive. */
function keepSmooth(result: Mesh, original: Mesh): void {
  const segs: [Vec3, Vec3][] = [];
  for (const e of original.edges.values()) if (e.smooth || e.soft) segs.push([e.v0.pos, e.v1.pos]);
  markSmooth(result, segs);
}

