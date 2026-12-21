import type { Transform } from './affine';
import { Vec3 } from './math';
import { Mesh, type Vertex } from './Mesh';
import type { Model } from './Model';

/**
 * Everything outside the active (edited) mesh, as world-coordinate meshes, so
 * snapping and picking can see it without knowing about transforms. Each part is
 * one placed mesh; `owner` is the instance in the active mesh it belongs to (what
 * clicking it selects). Parts without an owner are outside the open group.
 */
export interface ForeignPart {
  mesh: Mesh;
  owner?: number;
  /** Colour its unpainted faces show (the innermost painted instance's), for the eyedropper. */
  inherited?: string | null;
  /** World-space bounds, for skipping parts far from the cursor. */
  min: Vec3;
  max: Vec3;
}

export interface ForeignGeometry {
  parts: ForeignPart[];
}

/**
 * Builds ForeignGeometry, reusing parts between calls: a placed mesh is copied to
 * world space once and kept while the model's epoch is unchanged (only the active
 * mesh changes within an epoch). Meshes placed without any transform are used
 * directly, with no copy.
 */
export class ForeignCache {
  private epoch = -1;
  private parts = new Map<string, ForeignPart>();
  private readonly meshIds = new WeakMap<Mesh, number>();
  private nextMeshId = 1;

  build(model: Model): ForeignGeometry {
    if (model.epoch !== this.epoch) {
      this.parts.clear();
      this.epoch = model.epoch;
    }
    const active = model.active;
    const path = model.editPath;
    const used = new Map<string, ForeignPart>();
    model.traverse((mesh, toWorld, instances) => {
      if (mesh === active) return;
      const inside = instances.length > path.length && path.every((id, i) => instances[i]!.id === id);
      const owner = inside ? instances[path.length]!.id : undefined;
      const key = `${this.meshId(mesh)}|${owner ?? ''}|${toWorld.toArray().join(',')}`;
      let part = this.parts.get(key);
      if (!part) {
        const world = toWorld.isIdentity() ? mesh : copyWorld(mesh, toWorld);
        part = { mesh: world, owner, ...bounds(world) };
      }
      let inherited: string | null = null;
      for (let i = instances.length - 1; i >= 0 && !inherited; i--) inherited = instances[i]!.material ?? null;
      part.inherited = inherited;
      used.set(key, part);
    });
    this.parts = used;
    return { parts: [...used.values()] };
  }

  private meshId(mesh: Mesh): number {
    let id = this.meshIds.get(mesh);
    if (id === undefined) {
      id = this.nextMeshId++;
      this.meshIds.set(mesh, id);
    }
    return id;
  }
}

/** One-off build without caching (tests and simple callers). */
export function buildForeignGeometry(model: Model): ForeignGeometry {
  return new ForeignCache().build(model);
}

function bounds(mesh: Mesh): { min: Vec3; max: Vec3 } {
  let min = new Vec3(Infinity, Infinity, Infinity);
  let max = new Vec3(-Infinity, -Infinity, -Infinity);
  const grow = (p: Vec3) => {
    min = new Vec3(Math.min(min.x, p.x), Math.min(min.y, p.y), Math.min(min.z, p.z));
    max = new Vec3(Math.max(max.x, p.x), Math.max(max.y, p.y), Math.max(max.z, p.z));
  };
  for (const v of mesh.vertices.values()) grow(v.pos);
  for (const c of mesh.curves.values()) if (c.center) grow(c.center);
  for (const g of mesh.guides.values()) if (g.kind === 'point') grow(g.point);
  return { min, max };
}

/**
 * What snapping ignores while a selection is being moved, so it can't snap to itself
 * (or to where it was): the active mesh without the moving vertices (and every edge,
 * face and curve centre touching them), and the moving instances, whose world parts
 * are skipped by owner.
 */
export interface SnapExclusion {
  active: Mesh;
  owners: ReadonlySet<number>;
}

/** Builds a SnapExclusion for loose `vertices` and `instances` (ids) of the active mesh. */
export function snapExclusion(active: Mesh, vertices: Iterable<Vertex>, instances: Iterable<number>): SnapExclusion {
  const moving = new Set(vertices);
  return { active: moving.size ? copyWorld(active, null, (v) => !moving.has(v)) : active, owners: new Set(instances) };
}

/** Copies a mesh through `t` (null: unchanged), keeping only geometry whose vertices all pass `keep`. */
function copyWorld(src: Mesh, t: Transform | null, keep?: (v: Vertex) => boolean): Mesh {
  const dst = new Mesh();
  const at = (p: Vec3) => (t ? t.apply(p) : p);
  const dirOf = (d: Vec3) => (t ? t.applyDir(d) : d);
  const copies = new Map<Vertex, Vertex>();
  const dup = (v: Vertex) => {
    let c = copies.get(v);
    if (!c) {
      c = dst.addVertex(at(v.pos));
      copies.set(v, c);
    }
    return c;
  };
  // Curves first, so world copies of edges keep their curve (centre/tangent inference on groups).
  const kept = (e: { v0: Vertex; v1: Vertex }) => !keep || (keep(e.v0) && keep(e.v1));
  // A curve with any edge left out moves with the selection: its centre isn't a snap target.
  const dropped = new Set<number>();
  if (keep) for (const e of src.edges.values()) if (e.curve && !kept(e)) dropped.add(e.curve);
  const curveIds = new Map<number, number>();
  for (const [id, c] of src.curves) {
    if (c.center && c.normal && !dropped.has(id)) curveIds.set(id, dst.addCurve({ kind: c.kind, center: at(c.center), normal: dirOf(c.normal).normalize(), radius: c.radius }));
  }
  for (const e of src.edges.values()) {
    if (!kept(e)) continue;
    const a = dup(e.v0);
    const b = dup(e.v1);
    if (a === b) continue;
    const ne = dst.addEdge(a, b);
    ne.soft = e.soft;
    ne.hidden = e.hidden;
    ne.curve = curveIds.get(e.curve) ?? 0;
  }
  for (const f of src.faces.values()) {
    if (keep && (!f.outer.every(keep) || !f.holes.every((h) => h.every(keep)))) continue;
    try {
      dst.addFace(f.outer.map(dup), f.holes.map((h) => h.map(dup)), dirOf(f.normal)).material = f.material;
    } catch {
      // Degenerate after transforming (e.g. scaled flat): nothing to snap to.
    }
  }
  for (const g of src.guides.values()) {
    if (g.kind === 'line') dst.addGuideLine(at(g.point), dirOf(g.dir));
    else dst.addGuidePoint(at(g.point));
  }
  for (const v of copies.values()) dst.pruneVertex(v);
  return dst;
}
