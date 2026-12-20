import { TOL, Vec3 } from './math';
import type { Face, Mesh, Vertex } from './Mesh';
import { triangulateFace } from './triangulate';

// Offset Faces (Print menu): moves selected faces along their own normals by a
// distance, to tune a fit for printing (open a bore by 0.15 mm, deepen a pocket,
// thicken a tab). Unlike Push/Pull it adds no new faces: each corner of the moved
// faces slides so that every moved face's plane shifts by exactly the distance while
// every neighbouring face stays in its own plane (the neighbours stretch or shrink to
// follow). A cylinder's facets all move outward together, so a bore stays round.

export interface OffsetFacesResult {
  /** Faces moved. */
  faces: number;
  /** Volume added (positive) or removed (negative), mm³, if the mesh is closed. */
  volumeChange: number;
}

/**
 * The faces plus every face joined to them across soft edges: a whole curved
 * surface (a bore's facets) when one facet was picked.
 */
export function surfaceFaces(mesh: Mesh, seeds: Iterable<Face>): Face[] {
  const out = new Set<Face>();
  const stack = [...seeds].filter((f) => mesh.faces.get(f.id) === f);
  for (const f of stack) out.add(f);
  while (stack.length) {
    const f = stack.pop()!;
    for (const e of mesh.faceEdges(f)) {
      if (!e.soft) continue;
      for (const g of e.faces) {
        if (!out.has(g)) {
          out.add(g);
          stack.push(g);
        }
      }
    }
  }
  return [...out];
}

/**
 * Moves `faces` of `mesh` by `distance` mm along their normals (positive: out of
 * the part, adding material; negative: into it, so a hole gets wider). Throws a
 * readable error and leaves the work to the caller's transaction to undo if a
 * corner can't follow (the tip of a cone, half of a split flat face) or a face
 * would turn inside out.
 */
export function offsetFaces(mesh: Mesh, faces: Iterable<Face>, distance: number): OffsetFacesResult {
  const selected = new Set([...faces].filter((f) => mesh.faces.get(f.id) === f));
  if (selected.size === 0) throw new Error('Pick or select the faces to move.');
  if (!Number.isFinite(distance) || Math.abs(distance) < TOL) throw new Error('Type a distance other than 0 (e.g. -0.15 to widen a hole).');

  // Faces around each moved corner.
  const corners = new Set<Vertex>();
  for (const f of selected) for (const v of f.vertices) corners.add(v);
  const facesAt = (v: Vertex) => {
    const out = new Set<Face>();
    for (const e of v.edges) for (const f of e.faces) out.add(f);
    return out;
  };

  const moves = new Map<Vertex, Vec3>();
  for (const v of corners) {
    const rows = [...facesAt(v)].map((f) => ({ n: f.normal, b: selected.has(f) ? distance : 0 }));
    const x = solveCorner(rows, Math.abs(distance));
    if (!x) {
      throw new Error(
        `The corner at ${fmt(v.pos)} can't follow: the faces there can't all keep their planes (a cone tip, or part of a flat surface split by an edge). Pick whole surfaces.`,
      );
    }
    if (x.length() > 20 * Math.abs(distance) + TOL) {
      throw new Error(`The faces meet too shallowly at ${fmt(v.pos)}: that corner would move ${x.length().toFixed(2)} mm. Pick fewer faces.`);
    }
    moves.set(v, x);
  }

  const touched = new Set<Face>();
  for (const v of corners) for (const f of facesAt(v)) touched.add(f);
  const oldNormals = new Map([...touched].map((f) => [f, f.normal] as const));
  const volumeBefore = signedVolume(mesh);
  // Edges must not flip over (a side face shrinking past zero).
  const edges = new Set([...corners].flatMap((v) => [...v.edges]));
  const oldDirs = new Map([...edges].map((e) => [e, e.v1.pos.sub(e.v0.pos)] as const));
  const curves = new Set([...edges].map((e) => e.curve).filter((c) => c > 0));

  for (const [v, x] of moves) mesh.moveVertex(v, v.pos.add(x));

  for (const [v] of moves) {
    if (mesh.vertexAt(v.pos, v)) throw new Error(`That distance makes two corners meet at ${fmt(v.pos)}. Use a smaller distance.`);
  }
  for (const [e, d] of oldDirs) {
    const now = e.v1.pos.sub(e.v0.pos);
    if (now.length() < TOL || now.dot(d) <= 0) throw new Error('That distance is too large: a neighbouring face would shrink to nothing or turn over. Use a smaller distance.');
  }
  for (const f of touched) {
    if (!mesh.updateFaceNormal(f) || f.normal.dot(oldNormals.get(f)!) < 0.5) {
      throw new Error('That distance is too large: a face would turn inside out. Use a smaller distance.');
    }
    if (!mesh.isPlanar(f)) throw new Error("A neighbouring face would bend out of its plane, so it can't follow. Pick whole surfaces.");
  }
  for (const id of curves) refit(mesh, id);
  return { faces: selected.size, volumeChange: signedVolume(mesh) - volumeBefore };
}

/**
 * The smallest move x with n·x = b for every face around a corner (moved faces
 * shift by the distance, the others stay put), or null if they disagree. Rows are
 * orthogonalized one by one; a row that adds nothing new must agree with the rest.
 */
function solveCorner(rows: { n: Vec3; b: number }[], scale: number): Vec3 | null {
  const basis: { q: Vec3; c: number }[] = [];
  // Stay-put rows first, so a dependent moved row is checked against them.
  rows.sort((a, b) => Math.abs(a.b) - Math.abs(b.b));
  for (const { n, b } of rows) {
    let r = n;
    let rb = b;
    for (const { q, c } of basis) {
      const k = n.dot(q);
      r = r.addScaled(q, -k);
      rb -= k * c;
    }
    const len = r.length();
    if (len < 1e-6) {
      if (Math.abs(rb) > 1e-6 * Math.max(1, scale)) return null;
      continue;
    }
    basis.push({ q: r.scale(1 / len), c: rb / len });
  }
  return basis.reduce((x, { q, c }) => x.addScaled(q, c), new Vec3());
}

/** A curve whose points moved keeps its center info only if it's still a true circle/arc. */
function refit(mesh: Mesh, id: number): void {
  const info = mesh.curves.get(id);
  if (!info?.center || !info.normal) return;
  const pts = new Set<Vertex>();
  for (const e of mesh.curveEdges(id)) pts.add(e.v0).add(e.v1);
  const n = info.normal;
  const list = [...pts];
  const shift = list.reduce((s, v) => s + v.pos.sub(info.center!).dot(n), 0) / Math.max(1, list.length);
  const center = info.center.addScaled(n, shift);
  const radii = list.map((v) => v.pos.distanceTo(center));
  const min = Math.min(...radii);
  const max = Math.max(...radii);
  const flat = list.every((v) => Math.abs(v.pos.sub(center).dot(n)) <= TOL);
  if (flat && list.length > 0 && max - min <= 1e-6 * Math.max(1, max)) mesh.curves.set(id, { ...info, center, radius: (min + max) / 2 });
  else mesh.curves.set(id, { kind: info.kind });
}

function signedVolume(mesh: Mesh): number {
  let v = 0;
  for (const f of mesh.faces.values()) for (const [a, b, c] of triangulateFace(f)) v += a.dot(b.cross(c)) / 6;
  return v;
}

function fmt(p: Vec3): string {
  const r = (x: number) => Math.round(x * 100) / 100;
  return `(${r(p.x)}, ${r(p.y)}, ${r(p.z)})`;
}
