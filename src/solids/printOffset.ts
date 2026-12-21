import { TOL, Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import type { Model } from '../core/Model';
import type { PaintPatch } from '../core/paintTransfer';
import { addResultGroup, bodyName, bodyParts, checkBodies, paintOfPart, toManifold, trianglesOf } from './booleans';
import type { ManifoldToplevel } from './manifold';

// Print helpers on whole solids, done by the Manifold kernel:
// - Offset Solid grows (or shrinks) a part by a print clearance. Growing is the
//   Minkowski sum with a ball (every point within d of the part), shrinking the
//   Minkowski difference (every point at least d inside). That is the true offset:
//   faces move by exactly d, holes shrink/grow by d, and convex edges/corners grown
//   outward come out rounded with radius d (invisible at print-tolerance sizes).
// - Shell hollows a part: the inner core (the part shrunk by the wall) is subtracted,
//   leaving a closed void, optionally with a drain hole through the bottom.
// Both build a new group (as the solid tools do) and check it is a clean solid.

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

/** Faceting tolerance of the offset ball, mm (the error on rounded corners). */
const BALL_TOLERANCE = 0.01;

/**
 * Segments around the offset ball: enough that its facets stay within
 * BALL_TOLERANCE (or 2% of the radius for big offsets), 8..32, a multiple of 4.
 */
export function ballSegments(radius: number): number {
  const tol = Math.max(BALL_TOLERANCE, radius * 0.02);
  const n = tol >= radius ? 8 : Math.ceil(Math.PI / Math.acos(1 - tol / radius));
  return Math.min(32, Math.max(8, Math.ceil(n / 4) * 4));
}

export interface PrintSolidResult {
  instance: Instance;
  /** Volume before and after, mm³. */
  before: number;
  volume: number;
}

/** The body of a group as one Manifold in world coordinates, with its bounding box and precision. */
function bodyManifold(api: ManifoldToplevel, model: Model, inst: Instance, keep: <T extends Manifold>(m: T) => T, verb: string) {
  const problems = checkBodies(model, [inst]);
  if (problems.length) throw new Error(`${problems.map((p) => p.message).join(' ')} ${verb} only works on closed solids (see Tools > Solid Inspector).`);
  const parts = bodyParts(model, inst).filter((p) => p.mesh.faces.size > 0);
  let scale = 1;
  let min = new Vec3(Infinity, Infinity, Infinity);
  let max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const p of parts) for (const v of p.mesh.vertices.values()) {
    const w = p.toWorld.apply(v.pos);
    scale = Math.max(scale, Math.abs(w.x), Math.abs(w.y), Math.abs(w.z));
    min = new Vec3(Math.min(min.x, w.x), Math.min(min.y, w.y), Math.min(min.z, w.z));
    max = new Vec3(Math.max(max.x, w.x), Math.max(max.y, w.y), Math.max(max.z, w.z));
  } // prettier-ignore
  const precision = Math.max(TOL / scale, api.MIN_RELATIVE_PRECISION);
  const name = bodyName(model, inst);
  const pieces = parts.map((p) => keep(toManifold(api, p, name)));
  const body = keep((pieces.length === 1 ? pieces[0]! : keep(api.Manifold.union(pieces))).withPrecision(precision));
  return { body, min, max, name, precision, paint: parts.flatMap((p) => paintOfPart(p)) };
}

/** Rebuilds a kernel result as a new group in `mesh`; throws on kernel errors or an empty result. */
function finish(model: Model, mesh: Mesh, result: Manifold, name: string, opName: string, emptyMessage: string, paint: readonly PaintPatch[]): { instance: Instance; volume: number } {
  const status = result.status();
  if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this ${opName} (${status}).`);
  if (result.isEmpty()) throw new Error(emptyMessage);
  const m = result.getMesh64();
  const tris = trianglesOf(m.vertProperties, m.numProp, m.triVerts);
  const volume = tris.reduce((s, [p, q, r]) => s + p.dot(q.cross(r)) / 6, 0);
  return { instance: addResultGroup(model, mesh, tris, name, opName, paint), volume };
}

export interface OffsetSolidOptions {
  /** Leave the original in place (default: it is replaced). */
  keepOriginal?: boolean;
}

/**
 * Offsets a group/component of the active mesh by `distance` mm: positive grows it
 * (a peg gets fatter, its holes tighter), negative shrinks it (holes get looser).
 * Run inside model.transact with scope 'all'. Throws a readable error if the body
 * isn't a solid, the distance is zero, or a shrink leaves nothing.
 */
export function offsetSolid(api: ManifoldToplevel, model: Model, mesh: Mesh, inst: Instance, distance: number, options: OffsetSolidOptions = {}): PrintSolidResult {
  if (!Number.isFinite(distance) || Math.abs(distance) < TOL) throw new Error('Type a distance other than 0 (e.g. 0.2 to grow, -0.2 to shrink).');
  const owned: Manifold[] = [];
  const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
  try {
    const { body, min, max, name, precision, paint } = bodyManifold(api, model, inst, keep, 'Offset');
    if (distance < 0) {
      const smallest = Math.min(max.x - min.x, max.y - min.y, max.z - min.z);
      if (-2 * distance >= smallest) throw new Error(`Shrinking by ${-distance} mm would leave nothing: the part is only ${round(smallest)} mm thick.`);
    }
    const r = Math.abs(distance);
    const ball = keep(api.Manifold.sphere(r, ballSegments(r)));
    const result = keep(keep(distance > 0 ? body.minkowskiSum(ball) : body.minkowskiDifference(ball)).withPrecision(precision));
    const before = body.volume();
    const out = finish(model, mesh, result, name, 'Offset', `Shrinking by ${r} mm leaves nothing of ${name}: its walls are thinner than ${round(2 * r)} mm.`, paint);
    if (!options.keepOriginal) mesh.instances.delete(inst.id);
    return { instance: out.instance, before, volume: out.volume };
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
}

export interface ShellOptions {
  /** Diameter of a drain/escape hole straight down through the bottom wall (0 or unset: none). */
  drainHole?: number;
  keepOriginal?: boolean;
}

export interface ShellResult extends PrintSolidResult {
  /** Volume of the void, mm³. */
  cavity: number;
}

/**
 * Hollows a group/component, leaving walls `wall` mm thick all round (the void is
 * the part shrunk by the wall, so its corners follow the outside). For parts printed
 * without infill (resin, or vases); a closed void traps resin or powder unless it
 * gets a drain hole. Refuses walls of half the smallest dimension or more.
 */
export function shellSolid(api: ManifoldToplevel, model: Model, mesh: Mesh, inst: Instance, wall: number, options: ShellOptions = {}): ShellResult {
  if (!Number.isFinite(wall) || wall < TOL * 10) throw new Error('Type a wall thickness greater than 0 (e.g. 2).');
  const hole = options.drainHole ?? 0;
  if (!Number.isFinite(hole) || hole < 0) throw new Error('The drain hole diameter must be 0 (none) or more.');
  const owned: Manifold[] = [];
  const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
  try {
    const { body, min, max, name, precision, paint } = bodyManifold(api, model, inst, keep, 'Shell');
    const smallest = Math.min(max.x - min.x, max.y - min.y, max.z - min.z);
    if (2 * wall >= smallest) {
      throw new Error(`A ${round(wall)} mm wall is too thick: it must be less than half the part's smallest size (${round(smallest)} mm), so under ${round(smallest / 2)} mm.`);
    }
    const ball = keep(api.Manifold.sphere(wall, ballSegments(wall)));
    const inner = keep(keep(body.minkowskiDifference(ball)).withPrecision(precision));
    if (inner.isEmpty() || inner.volume() < TOL) throw new Error(`A ${round(wall)} mm wall leaves no room inside ${name}: it is thinner than ${round(2 * wall)} mm everywhere.`);
    let cutter = inner;
    if (hole > 0) {
      // Straight down from the floor of the void, through the bottom wall.
      const ib = inner.boundingBox();
      const [cx, cy] = drainSpot(inner, ib.min[2]!);
      const bottom = min.z - 1;
      const height = ib.min[2]! - bottom + Math.min(wall, (ib.max[2]! - ib.min[2]!) / 2);
      const drill = keep(keep(api.Manifold.cylinder(height, hole / 2, hole / 2, Math.max(12, ballSegments(hole / 2)))).translate([cx, cy, bottom]));
      cutter = keep(api.Manifold.union([inner, drill]));
    }
    const before = body.volume();
    const cavity = inner.volume();
    const out = finish(model, mesh, keep(body.subtract(cutter)), name, 'Shell', `Shelling ${name} left nothing.`, paint);
    if (!options.keepOriginal) mesh.instances.delete(inst.id);
    return { instance: out.instance, before, volume: out.volume, cavity };
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
}

/**
 * Where to drill: under the middle of the void if its floor is there, else under
 * the middle of the biggest floor triangle (a U-shaped void has no floor in the middle).
 */
function drainSpot(inner: Manifold, floorZ: number): [number, number] {
  const m = inner.getMesh64();
  const tris = trianglesOf(m.vertProperties, m.numProp, m.triVerts);
  const floor = tris.filter((t) => t.every((p) => Math.abs(p.z - floorZ) < 1e-6 * Math.max(1, Math.abs(floorZ)) + TOL));
  const b = inner.boundingBox();
  const cx = (b.min[0]! + b.max[0]!) / 2;
  const cy = (b.min[1]! + b.max[1]!) / 2;
  const area = ([a, p, q]: [Vec3, Vec3, Vec3]) => Math.abs((p.x - a.x) * (q.y - a.y) - (q.x - a.x) * (p.y - a.y)) / 2;
  const inside = ([a, p, q]: [Vec3, Vec3, Vec3]) => {
    const s = (u: Vec3, v: Vec3) => (v.x - u.x) * (cy - u.y) - (v.y - u.y) * (cx - u.x);
    const d = [s(a, p), s(p, q), s(q, a)];
    return d.every((x) => x >= 0) || d.every((x) => x <= 0);
  };
  if (floor.length === 0 || floor.some(inside)) return [cx, cy];
  const big = floor.reduce((x, t) => (area(t) > area(x) ? t : x));
  return [(big[0].x + big[1].x + big[2].x) / 3, (big[0].y + big[1].y + big[2].y) / 3];
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
