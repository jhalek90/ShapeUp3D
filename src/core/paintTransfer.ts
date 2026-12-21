import { Transform } from './affine';
import { Plane, PlaneProjector, pointInPolygon2D, TOL, Vec3, type Vec2 } from './math';
import type { Face } from './Mesh';
import type { Triangle } from './stl';

// Carrying colours through operations that rebuild geometry from triangles
// (booleans, Fillet/Chamfer, Thread, Follow Me merges, Offset Solid/Shell): the
// painted faces are captured before the operation, and each result triangle takes
// the colour of the source face it lies on (same plane, same facing, inside it).
// Triangles on no source face (a fillet's rounding, a thread's flanks, offset
// walls) take the colour of the neighbouring face they share the most edge length
// with (done in buildFromTriangles), else the body's main colour.
//
// Geometric matching works for every kernel operation without tracking ids
// through Manifold. Its cost is only paid when something is painted.

export interface PaintPatch {
  normal: Vec3;
  plane: Plane;
  proj: PlaneProjector;
  outer: Vec2[];
  holes: Vec2[][];
  min: Vec3;
  max: Vec3;
  /** Effective material; null = default. */
  material: string | null;
  /**
   * A weak patch only passes on a real colour: an unpainted weak face (e.g. a
   * subtract cutter's) leaves its triangles to take their neighbours' colour.
   */
  weak: boolean;
  area: number;
}

export interface CaptureOptions {
  /** Where the faces' coordinates go (default: identity). */
  toWorld?: Transform;
  /** Material for faces without their own (from the group they're in). */
  inherited?: string | null;
  weak?: boolean;
}

/** Records faces' outlines and (effective) materials. */
export function capturePaint(faces: Iterable<Face>, opts: CaptureOptions = {}): PaintPatch[] {
  const t = opts.toWorld ?? Transform.IDENTITY;
  const identity = t.isIdentity();
  const out: PaintPatch[] = [];
  for (const f of faces) {
    const map = (loop: readonly { pos: Vec3 }[]) => loop.map((v) => (identity ? v.pos : t.apply(v.pos)));
    const outer3 = map(f.outer);
    const normal = identity ? f.normal : t.applyDir(f.normal).normalize();
    const plane = Plane.fromPointNormal(outer3[0]!, normal);
    const proj = new PlaneProjector(plane);
    const outer = outer3.map((p) => proj.to2D(p));
    const holes = f.holes.map((h) => map(h).map((p) => proj.to2D(p)));
    let min = new Vec3(Infinity, Infinity, Infinity);
    let max = new Vec3(-Infinity, -Infinity, -Infinity);
    for (const p of outer3) {
      min = new Vec3(Math.min(min.x, p.x), Math.min(min.y, p.y), Math.min(min.z, p.z));
      max = new Vec3(Math.max(max.x, p.x), Math.max(max.y, p.y), Math.max(max.z, p.z));
    }
    const area2 = (loop: Vec2[]) => Math.abs(loop.reduce((s, p, i) => s + p.x * loop[(i + 1) % loop.length]!.y - loop[(i + 1) % loop.length]!.x * p.y, 0)) / 2;
    out.push({
      normal,
      plane,
      proj,
      outer,
      holes,
      min,
      max,
      material: f.material ?? opts.inherited ?? null,
      weak: !!opts.weak,
      area: area2(outer) - holes.reduce((s, h) => s + area2(h), 0),
    });
  }
  return out;
}

/** True if any captured face shows a colour (else colour transfer can be skipped). */
export function hasPaint(patches: readonly PaintPatch[]): boolean {
  return patches.some((p) => p.material !== null);
}

/** The material covering the most area (null if the default does, or nothing is captured). */
export function majorityMaterial(patches: readonly PaintPatch[]): string | null {
  const area = new Map<string | null, number>();
  for (const p of patches) if (!p.weak) area.set(p.material, (area.get(p.material) ?? 0) + p.area);
  let best: string | null = null;
  let bestArea = -1;
  for (const [m, a] of area) if (a > bestArea) [best, bestArea] = [m, a];
  return best;
}

/** Per-triangle colours for buildFromTriangles: a material, null (default), or undefined (decide from neighbours). */
export interface TrianglePaint {
  materials: (string | null | undefined)[];
  /** For faces with no coloured neighbour either. */
  fallback: string | null;
}

/**
 * The colour of each triangle (coordinates as captured, plus `offset`), or
 * undefined if nothing captured is painted (nothing to do).
 */
export function paintTriangles(tris: readonly Triangle[], patches: readonly PaintPatch[], offset: Vec3 = Vec3.ZERO): TrianglePaint | undefined {
  if (!hasPaint(patches)) return undefined;
  const slack = TOL * 10;
  const materials = tris.map(([a, b, c]) => {
    const n = b.sub(a).cross(c.sub(a));
    if (n.length() < 1e-12) return undefined;
    const nn = n.normalize();
    const p = a.add(b).add(c).scale(1 / 3).add(offset);
    for (const s of patches) {
      if (p.x < s.min.x - slack || p.y < s.min.y - slack || p.z < s.min.z - slack) continue;
      if (p.x > s.max.x + slack || p.y > s.max.y + slack || p.z > s.max.z + slack) continue;
      // A subtract's cutter faces come back facing the other way (they line the cut),
      // so weak (cutter) patches match either facing.
      const d = nn.dot(s.normal);
      if ((s.weak ? Math.abs(d) : d) < 1 - 1e-6 || Math.abs(s.plane.signedDistance(p)) > slack) continue;
      const q = s.proj.to2D(p);
      if (!pointInPolygon2D(q, s.outer) || s.holes.some((h) => pointInPolygon2D(q, h))) continue;
      return s.weak && s.material === null ? undefined : s.material;
    }
    return undefined;
  });
  return { materials, fallback: majorityMaterial(patches) };
}
