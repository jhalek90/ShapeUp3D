import { Transform } from './affine';
import { copyInstance, instanceBounds } from './groups';
import { Plane, Vec3 } from './math';
import type { Edge, Face, Instance, Mesh } from './Mesh';
import type { Model } from './Model';
import { eraseEdges } from './ops';
import { copyGeometry, transformVertices, verticesOf } from './transform';

// Mirroring: Mirror tool (copy or in place, about any plane) and Flip Along
// (in place, about an axis plane through the selection's centre).
//
// A mirror has determinant -1. Loose geometry is re-wound as it's mirrored (faces
// keep facing outward); groups and components just get the mirrored placement and
// everything that turns a placed mesh into triangles reverses the winding when
// the placement mirrors (renderer, STL export, booleans, snapping copies).

export type MirrorAxis = 'x' | 'y' | 'z';
const AXIS: Record<MirrorAxis, Vec3> = { x: Vec3.X, y: Vec3.Y, z: Vec3.Z };

export interface MirrorItems {
  faces: readonly Face[];
  edges: readonly Edge[];
  instances: readonly Instance[];
}

/**
 * Mirrors geometry and instances of `mesh` in the plane through `point` with
 * `normal`. With `copy`, the originals stay and mirrored copies are added; a copied
 * face landing exactly on its original (the cut face of a half part lying on the
 * mirror plane) cancels out with it, so a mirrored half joins its original into one
 * closed solid.
 */
export function mirrorItems(model: Model, mesh: Mesh, items: MirrorItems, point: Vec3, normal: Vec3, copy: boolean): void {
  const t = Transform.mirror(point, normal);
  const map = (p: Vec3) => t.apply(p);
  const faces = items.faces.filter((f) => mesh.faces.has(f.id));
  const edges = items.edges.filter((e) => mesh.edges.has(e.id));
  if (copy) {
    if (faces.length || edges.length) {
      copyGeometry(mesh, faces, edges, map);
      removeSeam(mesh, Plane.fromPointNormal(point, normal.normalize()));
    }
    for (const inst of items.instances) copyInstance(model, mesh, inst, t);
  } else {
    if (faces.length || edges.length) transformVertices(mesh, verticesOf(faces, edges), map);
    for (const inst of items.instances) inst.transform = t.multiply(inst.transform);
  }
}

/**
 * Removes pairs of coincident, opposite faces lying in `plane` (the inner wall
 * where a mirrored copy meets its original), then merges coplanar faces across the
 * seam edges left behind, and drops seam edges that no longer bound anything.
 */
export function removeSeam(mesh: Mesh, plane: Plane): void {
  const inPlane = [...mesh.faces.values()].filter((f) => f.vertices.every((v) => plane.contains(v.pos)));
  const byKey = new Map<string, Face[]>();
  for (const f of inPlane) {
    const key = f.vertices
      .map((v) => v.id)
      .sort((a, b) => a - b)
      .join(',');
    byKey.set(key, [...(byKey.get(key) ?? []), f]);
  }
  const seamEdges = new Set<Edge>();
  for (const group of byKey.values()) {
    if (group.length !== 2) continue;
    const [a, b] = group as [Face, Face];
    if (a.normal.dot(b.normal) > -0.999) continue;
    for (const e of mesh.faceEdges(a)) seamEdges.add(e);
    mesh.removeFace(a);
    mesh.removeFace(b);
  }
  if (seamEdges.size === 0) return;
  const orphans: Edge[] = [];
  const merge: Edge[] = [];
  for (const e of seamEdges) {
    if (!mesh.edges.has(e.id)) continue;
    if (e.faces.size === 0) orphans.push(e);
    else if (e.faces.size === 2) {
      const [f, g] = [...e.faces] as [Face, Face];
      if (f.plane.coincides(g.plane) && f.normal.dot(g.normal) > 0) merge.push(e);
    }
  }
  for (const e of orphans) if (mesh.edges.has(e.id)) mesh.removeEdge(e);
  // eraseEdges merges the two coplanar faces on each side of a seam edge.
  eraseEdges(mesh, merge);
  for (const e of orphans) {
    for (const v of [e.v0, e.v1]) if (mesh.vertices.has(v.id) && v.edges.size === 0) mesh.pruneVertex(v);
  }
}

/** Axis-aligned bounds (in `mesh` coordinates) of geometry and instances. */
export function itemsBounds(model: Model, items: MirrorItems): { min: Vec3; max: Vec3 } | null {
  const pts: Vec3[] = [];
  for (const v of verticesOf(items.faces, items.edges)) pts.push(v.pos);
  for (const inst of items.instances) {
    const b = instanceBounds(model, inst);
    if (b) pts.push(b.min, b.max);
  }
  if (pts.length === 0) return null;
  return {
    min: new Vec3(Math.min(...pts.map((p) => p.x)), Math.min(...pts.map((p) => p.y)), Math.min(...pts.map((p) => p.z))),
    max: new Vec3(Math.max(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.z))),
  };
}

/**
 * SketchUp's Flip Along: mirrors in place along an axis. `frame: 'world'` flips the
 * whole selection along a world (red/green/blue) axis through the centre of its
 * bounding box; `frame: 'own'` flips each group/component along its own axis
 * through the centre of its own box (loose geometry uses the world axes).
 * Returns false if there was nothing to flip.
 */
export function flipAlong(model: Model, mesh: Mesh, items: MirrorItems, axis: MirrorAxis, frame: 'world' | 'own' = 'world'): boolean {
  if (frame === 'own') {
    for (const inst of items.instances) {
      const local = instanceBounds(model, { id: -1, definition: inst.definition, transform: Transform.IDENTITY });
      if (!local) continue;
      const c = local.min.lerp(local.max, 0.5);
      const f = { x: axis === 'x' ? -1 : 1, y: axis === 'y' ? -1 : 1, z: axis === 'z' ? -1 : 1 };
      inst.transform = inst.transform.multiply(Transform.scaling(c, f));
    }
    const loose = { faces: items.faces, edges: items.edges, instances: [] };
    const b = itemsBounds(model, loose);
    if (b) mirrorItems(model, mesh, loose, b.min.lerp(b.max, 0.5), AXIS[axis], false);
    return items.instances.length > 0 || b !== null;
  }
  const b = itemsBounds(model, items);
  if (!b) return false;
  mirrorItems(model, mesh, items, b.min.lerp(b.max, 0.5), AXIS[axis], false);
  return true;
}
