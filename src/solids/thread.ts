import { faceComponents, isClosedComponent } from '../core/followme';
import { buildFromTriangles } from '../core/importMesh';
import { capturePaint, paintTriangles } from '../core/paintTransfer';
import { TOL, Vec3 } from '../core/math';
import { Mesh, type Edge, type Face, type Vertex } from '../core/Mesh';
import { analyzeMesh, isWatertight } from '../core/solid';
import type { Triangle } from '../core/stl';
import { copyGeometry } from '../core/transform';
import { meshToManifold } from './booleans';
import type { ManifoldToplevel } from './manifold';

// Threads: real helical ISO metric threads (ISO 68-1 basic profile, 60°) cut into a
// round hole (internal) or formed on a round boss/shank (external), done in the
// Manifold kernel like the other solid tools.
//
// The threaded surface is a height field in cylindrical coordinates: its radius only
// depends on the axial phase u = z − h·P·θ/2π (h = +1 right-hand, −1 left-hand), so it
// is meshed on a helical grid: N columns per turn, and along each column one row per
// corner of the profile (4 for the nut, 11 for the bolt with its rounded root). Each
// row is a helix, so the crest flats and flanks come out exactly with few triangles.
// The grid runs a few pitches past both ends, where it fades to a plain cylinder and is
// closed by a cone to a point on the axis; Manifold then trims it flat at the real ends.
// - Internal: the hole is filled (so a hole wider than the minor diameter is re-bored)
//   and the threaded "bolt-shaped" cutter is subtracted.
// - External: the boss is cut away over the thread length and the threaded rod added.
// The print clearance moves the whole profile outward (internal) or inward (external).

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

export type ThreadKind = 'internal' | 'external';
export type Hand = 'right' | 'left';

/** ISO 261 coarse pitches by nominal diameter. */
export const COARSE_PITCH: Readonly<Record<number, number>> = { 3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 14: 2, 16: 2, 20: 2.5, 24: 3 };
/** Fine pitches offered as presets. */
export const FINE_PITCHES: Readonly<Record<number, readonly number[]>> = { 10: [1.25, 1, 0.75] };
export const DEFAULT_CLEARANCE = 0.2;
export const DEFAULT_SEGMENTS = 32;
/** Least wall left around an internal thread (two 0.4 mm perimeters). */
export const MIN_WALL = 0.8;

/** All presets, coarse then fine, e.g. { label: 'M10x1.25', nominal: 10, pitch: 1.25 }. */
export function threadPresets(): { label: string; nominal: number; pitch: number }[] {
  const out: { label: string; nominal: number; pitch: number }[] = [];
  for (const [d, p] of Object.entries(COARSE_PITCH)) {
    out.push({ label: threadLabel(Number(d), p), nominal: Number(d), pitch: p });
    for (const f of FINE_PITCHES[Number(d)] ?? []) out.push({ label: threadLabel(Number(d), f), nominal: Number(d), pitch: f });
  }
  return out;
}

const fmt = (x: number) => String(Math.round(x * 1000) / 1000);

export function threadLabel(nominal: number, pitch: number): string {
  return `M${fmt(nominal)}x${fmt(pitch)}`;
}

/** Fundamental triangle height of a 60° thread. */
export function fundamentalHeight(pitch: number): number {
  return (Math.sqrt(3) / 2) * pitch;
}

/**
 * Finished diameters including the clearance: internal major D + 2c and minor
 * D1 = D − 1.0825·P + 2c; external major d − 2c and minor d3 = d − 1.2269·P − 2c.
 */
export function threadDiameters(kind: ThreadKind, nominal: number, pitch: number, clearance: number): { major: number; minor: number } {
  const H = fundamentalHeight(pitch);
  if (kind === 'internal') return { major: nominal + 2 * clearance, minor: nominal - (5 / 4) * H + 2 * clearance };
  return { major: nominal - 2 * clearance, minor: nominal - (17 / 12) * H - 2 * clearance };
}

/** Root rounding of the external thread, in segments (15° each over 120°). */
const ROOT_SEGMENTS = 8;

/**
 * The thread's boundary radius at axial phase u over one pitch [0, P), as corners of a
 * piecewise-linear profile. u = 0 is where the bolt-crest flat begins.
 * Internal (the space inside the nut): major flat P/8 wide, 60° flanks, minor flat P/4.
 * External (the bolt): crest flat P/8 at the major, flanks, root arc of radius H/6.
 */
export function profileKnots(kind: ThreadKind, nominal: number, pitch: number, clearance: number): { u: number; r: number }[] {
  const P = pitch;
  const H = fundamentalHeight(P);
  const R = nominal / 2;
  if (kind === 'internal') {
    const maj = R + clearance;
    const min = R - (5 / 8) * H + clearance;
    return [
      { u: 0, r: maj },
      { u: P / 8, r: maj },
      { u: (7 * P) / 16, r: min },
      { u: (11 * P) / 16, r: min },
    ];
  }
  const maj = R - clearance;
  const rootR = H / 6;
  const apex = R - (7 / 8) * H; // the sharp V of the groove
  const centerR = apex + 2 * rootR - clearance;
  const centerU = (9 * P) / 16; // middle of the groove
  const out = [
    { u: 0, r: maj },
    { u: P / 8, r: maj },
  ];
  for (let i = 0; i <= ROOT_SEGMENTS; i++) {
    const phi = (-60 + (120 * i) / ROOT_SEGMENTS) * (Math.PI / 180);
    out.push({ u: centerU + rootR * Math.sin(phi), r: centerR - rootR * Math.cos(phi) });
  }
  return out;
}

/** Exact radius of the (continuous) profile at phase u, for tests and checks. */
export function profileRadius(knots: readonly { u: number; r: number }[], pitch: number, u: number): number {
  const x = ((u % pitch) + pitch) % pitch;
  for (let i = 0; i < knots.length; i++) {
    const a = knots[i]!;
    const b = i + 1 < knots.length ? knots[i + 1]! : { u: pitch, r: knots[0]!.r };
    if (x >= a.u && x <= b.u) return b.u === a.u ? a.r : a.r + ((b.r - a.r) * (x - a.u)) / (b.u - a.u);
  }
  return knots[0]!.r;
}

// ---- Finding the round hole / boss ------------------------------------------------------

/** A full cylindrical wall: a round hole (internal) or a round boss (external). */
export interface CylinderWall {
  faces: Face[];
  /** Unit axis; t = (p − origin)·axis runs from tMin to tMax along the wall. */
  axis: Vec3;
  origin: Vec3;
  radius: number;
  kind: ThreadKind;
  tMin: number;
  tMax: number;
  /** Whether the wall opens into air past each end (a hole's mouth, a boss's free end). */
  openMin: boolean;
  openMax: boolean;
}

/** Faces next to each other bending by less than this are one curved wall. */
const WALL_BEND_DEGREES = 35;

function faceArea(f: Face): number {
  let a = 0;
  for (const loop of f.loops) {
    let s = new Vec3();
    for (let i = 0; i < loop.length; i++) s = s.add(loop[i]!.pos.cross(loop[(i + 1) % loop.length]!.pos));
    a += (loop === f.outer ? 1 : -1) * Math.abs(s.dot(f.normal)) / 2;
  }
  return a;
}

/** The smooth patch of faces reached from `seed` across gentle bends (a faceted curved wall). */
function smoothPatch(mesh: Mesh, seed: Face, allowed?: ReadonlySet<Face>): Set<Face> {
  const cos = Math.cos((WALL_BEND_DEGREES * Math.PI) / 180);
  const out = new Set<Face>([seed]);
  const queue = [seed];
  while (queue.length) {
    const f = queue.pop()!;
    for (const e of mesh.faceEdges(f)) {
      for (const g of e.faces) {
        if (out.has(g) || (allowed && !allowed.has(g))) continue;
        if (g.normal.dot(f.normal) < cos) continue;
        out.add(g);
        queue.push(g);
      }
    }
  }
  return out;
}

/** Fits a cylinder to a patch of faces, or says why it isn't one. */
export function cylinderFromFaces(mesh: Mesh, faces: readonly Face[]): CylinderWall | string {
  if (faces.length < 6) return 'That is not a round hole or boss (pick the curved wall of a hole, or its rim edge).';
  // Axis: across the two most different normals; every normal must be square to it.
  let axis: Vec3 | null = null;
  let best = 0;
  const ns = faces.map((f) => f.normal);
  for (let i = 0; i < ns.length; i++) {
    for (let j = i + 1; j < ns.length; j++) {
      const c = ns[i]!.cross(ns[j]!);
      const l = c.length();
      if (l > best) {
        best = l;
        axis = c.scale(1 / l);
      }
    }
  }
  if (!axis || best < 0.2) return 'That wall is not round enough to find an axis.';
  if (ns.some((n) => Math.abs(n.dot(axis!)) > 0.02)) return 'That is not a straight round hole or boss (its wall is tapered or not round).';
  // Make the axis point "up" where that's meaningful, so ends are stable.
  if (axis.z < -1e-9 || (Math.abs(axis.z) < 1e-9 && (axis.y < -1e-9 || (Math.abs(axis.y) < 1e-9 && axis.x < 0)))) axis = axis.negate();
  const e1 = perpendicular(axis);
  const e2 = axis.cross(e1);
  const verts = [...new Set(faces.flatMap((f) => f.vertices))];
  // Algebraic (Kåsa) circle fit in the plane across the axis.
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0; // prettier-ignore
  for (const v of verts) {
    const x = v.pos.dot(e1);
    const y = v.pos.dot(e2);
    const z = x * x + y * y;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z; // prettier-ignore
  }
  const n = verts.length;
  const sol = solve3x3(
    [
      [sxx, sxy, sx],
      [sxy, syy, sy],
      [sx, sy, n],
    ],
    [sxz, syz, sz],
  );
  if (!sol) return 'That wall is not round enough to find its centre.';
  const cx = sol[0] / 2;
  const cy = sol[1] / 2;
  const radius = Math.sqrt(Math.max(0, sol[2] + cx * cx + cy * cy));
  const origin = e1.scale(cx).add(e2.scale(cy));
  const radial = (p: Vec3) => {
    const d = p.sub(origin);
    return d.sub(axis!.scale(d.dot(axis!)));
  };
  // Every vertex on the circle, and the wall goes all the way round.
  if (radius < TOL * 10) return 'That wall is too small to thread.';
  if (verts.some((v) => Math.abs(radial(v.pos).length() - radius) > Math.max(0.02 * radius, 0.01))) return 'That wall is not a round hole or boss.';
  const angles = faces.map((f) => Math.atan2(f.normal.dot(e2), f.normal.dot(e1))).sort((a, b) => a - b);
  let gap = angles[0]! + 2 * Math.PI - angles[angles.length - 1]!;
  for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i]! - angles[i - 1]!);
  if (gap > Math.PI / 3 + 1e-6) return 'That wall does not go all the way round (only full round holes and bosses can be threaded).';
  const ts = verts.map((v) => v.pos.sub(origin).dot(axis!));
  const tMin = Math.min(...ts);
  const tMax = Math.max(...ts);
  // A real wall covers its whole band (a helical strip, e.g. a thread's crest flat, doesn't).
  const area = faces.reduce((s, f) => s + faceArea(f), 0);
  if (area < 0.9 * 2 * Math.PI * radius * (tMax - tMin)) return 'That wall is not a plain round hole or boss (is it threaded already?).';
  let inward = 0;
  for (const f of faces) {
    const c = f.vertices.reduce((s, v) => s.add(v.pos), new Vec3()).scale(1 / f.vertices.length);
    inward += f.normal.dot(radial(c)) < 0 ? 1 : -1;
  }
  const kind: ThreadKind = inward > 0 ? 'internal' : 'external';
  const wallSet = new Set(faces);
  // An end is open when the faces around its rim face away from the wall's other end.
  const openAt = (t: number, out: number) => {
    let s = 0;
    for (const f of faces) {
      for (const e of mesh.faceEdges(f)) {
        const along = (v: Vertex) => Math.abs(v.pos.sub(origin).dot(axis!) - t) < Math.max(TOL * 10, 1e-3 * (tMax - tMin));
        if (!along(e.v0) || !along(e.v1)) continue;
        for (const g of e.faces) if (!wallSet.has(g)) s += g.normal.dot(axis!) * out;
      }
    }
    return s > 0;
  };
  return {
    faces: [...faces],
    axis,
    origin,
    radius,
    kind,
    tMin,
    tMax,
    openMin: openAt(tMin, -1),
    openMax: openAt(tMax, 1),
  };
}

/** The round wall that `seed` (a wall face) belongs to. */
export function cylinderFromFace(mesh: Mesh, seed: Face): CylinderWall | string {
  return cylinderFromFaces(mesh, [...smoothPatch(mesh, seed)]);
}

/** The round wall at a rim edge (or any edge of the wall), and which end of it the edge is at. */
export function cylinderFromEdge(mesh: Mesh, edge: Edge): { wall: CylinderWall; end: 'min' | 'max' } | string {
  let why = 'That edge is not on a round hole or boss.';
  for (const f of edge.faces) {
    const w = cylinderFromFace(mesh, f);
    if (typeof w === 'string') {
      why = w;
      continue;
    }
    return { wall: w, end: nearestEnd(w, edge.midpoint) };
  }
  return why;
}

/** Every full round wall among `faces` (default: the whole mesh). */
export function findCylinders(mesh: Mesh, faces: Iterable<Face> = mesh.faces.values()): CylinderWall[] {
  const pool = new Set(faces);
  const seen = new Set<Face>();
  const out: CylinderWall[] = [];
  for (const f of pool) {
    if (seen.has(f)) continue;
    const patch = smoothPatch(mesh, f, pool);
    for (const g of patch) seen.add(g);
    if (patch.size < 6) continue;
    const w = cylinderFromFaces(mesh, [...patch]);
    if (typeof w !== 'string') out.push(w);
  }
  return out;
}

export function nearestEnd(w: CylinderWall, p: Vec3): 'min' | 'max' {
  const t = p.sub(w.origin).dot(w.axis);
  return Math.abs(t - w.tMin) < Math.abs(t - w.tMax) ? 'min' : 'max';
}

/** The end a thread starts from by default: an open end, the upper one if both are. */
export function defaultStart(w: CylinderWall): 'min' | 'max' {
  if (w.openMax && !w.openMin) return 'max';
  if (w.openMin && !w.openMax) return 'min';
  return w.axis.z < -1e-6 ? 'min' : 'max';
}

/** The preset closest to a wall: a hole between the minor and a little over the major takes that size; otherwise the nearest nominal. */
export function suggestNominal(w: CylinderWall): number {
  const d = 2 * w.radius;
  const sizes = Object.keys(COARSE_PITCH).map(Number);
  if (w.kind === 'internal') {
    const fits = sizes.filter((s) => d >= s - 1.0825 * COARSE_PITCH[s]! - 0.05 && d <= s + 0.6);
    if (fits.length) return fits.reduce((a, b) => (Math.abs(b - d) < Math.abs(a - d) ? b : a));
  }
  return sizes.reduce((a, b) => (Math.abs(b - d) < Math.abs(a - d) ? b : a));
}

// ---- The operation ----------------------------------------------------------------------

export interface ThreadOptions {
  nominal: number;
  pitch: number;
  hand?: Hand;
  /** Radial print clearance, mm (internal grows, external shrinks). */
  clearance?: number;
  /** Thread length from the start end, mm; default the whole wall. */
  length?: number;
  /** Which end of the wall the thread starts at; default an open end (the upper one). */
  start?: 'min' | 'max';
  /** 45° lead-in chamfer at the start, mm (0 = none). */
  chamferStart?: number;
  /** 45° chamfer where the thread leaves an open far end, mm. */
  chamferEnd?: number;
  /** Length over which the thread fades out at a far end inside the material, mm. */
  runout?: number;
  /** Segments per turn. */
  segments?: number;
}

export interface ThreadResult {
  kind: ThreadKind;
  label: string;
  hand: Hand;
  clearance: number;
  /** Finished diameters including the clearance. */
  major: number;
  minor: number;
  length: number;
  turns: number;
  /** Volume after minus before, mm³. */
  volumeChange: number;
  volume: number;
  triangles: number;
}

/** Plain-text summary for the status bar and reports. */
export function describeThread(r: ThreadResult): string {
  const what = r.kind === 'internal' ? 'internal' : 'external';
  return (
    `${r.label} ${what}${r.hand === 'left' ? ' left-hand' : ''}, ${fmt(r.length)} mm long (${fmt(r.turns)} turns): ` +
    `major ${fmt(r.major)} mm, minor ${fmt(r.minor)} mm incl. ${fmt(r.clearance)} mm clearance`
  );
}

/** Works out the thread without building it: diameters and checks. Throws a readable error when it can't be done. */
export function planThread(w: CylinderWall, opts: ThreadOptions) {
  const P = opts.pitch;
  const c = opts.clearance ?? DEFAULT_CLEARANCE;
  if (!(opts.nominal > 0) || !Number.isFinite(opts.nominal)) throw new Error('The thread diameter must be more than zero.');
  if (!(P > 0) || !Number.isFinite(P)) throw new Error('The pitch must be more than zero.');
  if (P > opts.nominal / 2) throw new Error(`A pitch of ${fmt(P)} mm is too coarse for ${fmt(opts.nominal)} mm.`);
  if (!Number.isFinite(c) || Math.abs(c) > P / 2) throw new Error(`The clearance must be between 0 and ${fmt(P / 2)} mm for this pitch.`);
  const label = threadLabel(opts.nominal, P);
  const d = threadDiameters(w.kind, opts.nominal, P, c);
  if (d.minor / 2 < 0.5) throw new Error(`${label} is too small: its core would be under 1 mm.`);
  const start = opts.start ?? defaultStart(w);
  const startOpen = start === 'max' ? w.openMax : w.openMin;
  const farOpen = start === 'max' ? w.openMin : w.openMax;
  const what = w.kind === 'internal' ? 'hole' : 'boss';
  if (!startOpen) throw new Error(`A thread has to start at an open end of the ${what}; that end is closed.`);
  const depth = w.tMax - w.tMin;
  const length = opts.length ?? depth;
  if (!(length > 0) || length > depth + 1e-6) throw new Error(`The thread can be at most ${fmt(depth)} mm long (the ${what} depth).`);
  if (length < 2 * P - 1e-9) {
    throw new Error(`The ${what} is too short for ${label}: a thread needs at least 2 pitches (${fmt(2 * P)} mm), this is ${fmt(length)} mm.`);
  }
  const chamferStart = Math.max(0, opts.chamferStart ?? 0);
  const chamferEnd = Math.max(0, opts.chamferEnd ?? 0);
  if (chamferStart + chamferEnd > length / 2) throw new Error('The chamfers are too large for this thread length.');
  const fullLength = length >= depth - 1e-6;
  const innerOpen = fullLength && farOpen;
  const runout = innerOpen ? 0 : Math.max(0, opts.runout ?? 0);
  if (runout > length / 2) throw new Error('The runout can be at most half the thread length.');
  return { label, start, length, innerOpen, chamferStart, chamferEnd: innerOpen ? chamferEnd : 0, runout, clearance: c, ...d };
}

/**
 * Threads a round wall of `mesh` (run inside model.transact). The wall's solid is
 * rebuilt in place. Throws a readable error, leaving the mesh unchanged, when the
 * thread doesn't fit (too short, wall too thin, not a closed solid…).
 */
export function addThread(api: ManifoldToplevel, mesh: Mesh, wall: CylinderWall, opts: ThreadOptions): ThreadResult {
  const plan = planThread(wall, opts);
  const P = opts.pitch;
  const hand: Hand = opts.hand ?? 'right';
  const N = Math.max(12, Math.min(96, Math.round(opts.segments ?? DEFAULT_SEGMENTS)));
  const kind = wall.kind;

  // The closed solid the wall belongs to.
  const comp = faceComponents(mesh).find((c) => c.has(wall.faces[0]!));
  if (!comp || !isClosedComponent(mesh, comp)) {
    throw new Error("The hole or boss isn't part of a closed solid (Solid Inspector can show why). Threads only work on solids.");
  }

  // Local frame: z along the axis pointing out of the material at the start end, z = 0 at the start.
  const a = plan.start === 'max' ? wall.axis : wall.axis.negate();
  const O = wall.origin.add(wall.axis.scale(plan.start === 'max' ? wall.tMax : wall.tMin));
  const e1 = perpendicular(a);
  const e2 = a.cross(e1);
  const toWorld = (x: number, y: number, z: number) => O.add(e1.scale(x)).add(e2.scale(y)).add(a.scale(z));
  const L = plan.length;
  const ext = Math.max(P, 1) + plan.chamferStart + plan.chamferEnd;

  const body = new Mesh();
  copyGeometry(mesh, comp, [], (p) => p, body);
  const before = analyzeMesh(body).volume;
  const softSegs: [Vec3, Vec3][] = [];
  for (const e of body.edges.values()) if (e.soft || e.smooth) softSegs.push([e.v0.pos, e.v1.pos]);

  let scale = 1;
  for (const v of body.vertices.values()) scale = Math.max(scale, Math.abs(v.pos.x), Math.abs(v.pos.y), Math.abs(v.pos.z));
  const precision = Math.max(TOL / (scale + ext), api.MIN_RELATIVE_PRECISION);

  const knots = profileKnots(kind, opts.nominal, P, plan.clearance);
  const rMin = Math.min(...knots.map((k) => k.r));
  const rMaj = Math.max(...knots.map((k) => k.r));

  const owned: Manifold[] = [];
  const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
  const solid = (tris: Triangle[]) => keep(manifoldFromTriangles(api, tris));
  const frustum = (r0: number, z0: number, r1: number, z1: number, n = 96) => solid(frustumTriangles(r0, z0, r1, z1, n, toWorld));
  const trim = (m: Manifold, zLo: number, zHi: number) => {
    const lo = keep(m.trimByPlane(a.toArray(), a.dot(O) + zLo));
    return keep(lo.trimByPlane(a.negate().toArray(), -(a.dot(O) + zHi)));
  };
  let tris: Triangle[];
  let triangles = 0;
  try {
    let result = keep(keep(meshToManifold(api, body, 'The solid')).withPrecision(precision));
    if (kind === 'internal') {
      // Fill the old hole over the thread length (it may be wider than the new bore).
      const fillR = (wall.radius + 0.01) / Math.cos(Math.PI / 96);
      result = keep(keep(api.Manifold.union([result, frustum(fillR, -L, fillR, 0)])).withPrecision(precision));
      // Enough wall all round?
      const probe = frustum(rMaj + MIN_WALL, -L, rMaj + MIN_WALL, 0);
      const inside = keep(result.intersect(probe)).volume();
      if (inside < probe.volume() * (1 - 1e-4)) {
        throw new Error(
          `The wall around the hole is too thin for ${plan.label}: it needs at least ${fmt(MIN_WALL)} mm of material around the ${fmt(2 * rMaj)} mm thread over its whole length.`,
        );
      }
      const zLo = plan.innerOpen ? -L - ext : -L;
      const cutter = trim(solid(threadSolidTriangles(knots, P, hand, N, zLo, ext, kind, plan.runout > 0 ? { zIn: -L, length: plan.runout } : null, toWorld)), zLo, ext);
      const cuts = [cutter];
      if (plan.chamferStart > 0) {
        const r0 = rMaj + plan.chamferStart;
        const depth = r0 - rMin + 0.01;
        cuts.push(frustum(r0 + 1, 1, Math.max(rMin - 0.01, 0.1), -depth));
      }
      if (plan.chamferEnd > 0) {
        const r0 = rMaj + plan.chamferEnd;
        const depth = r0 - rMin + 0.01;
        cuts.push(frustum(Math.max(rMin - 0.01, 0.1), -L + depth, r0 + 1, -L - 1));
      }
      result = keep(result.subtract(keep(api.Manifold.union(cuts))));
    } else {
      // Remove the boss over the thread length, then add the threaded rod in its place.
      const sleeveR = (Math.max(wall.radius, rMaj) + 0.02) / Math.cos(Math.PI / 96);
      const zLo = plan.innerOpen ? -L - ext : -L;
      result = keep(result.subtract(frustum(sleeveR, zLo, sleeveR, ext)));
      let rod = trim(solid(threadSolidTriangles(knots, P, hand, N, -L, 0, kind, plan.runout > 0 ? { zIn: -L, length: plan.runout } : null, toWorld)), -L, 0);
      // Lead-in chamfers: cut a ring off the crest at the free end(s).
      const rings: Manifold[] = [];
      if (plan.chamferStart > 0) {
        const r0 = rMaj - plan.chamferStart;
        const ringOuter = frustum(rMaj + 1, -plan.chamferStart - 1, rMaj + 1, 1);
        rings.push(keep(ringOuter.subtract(frustum(Math.max(r0 - 1, 0.1), 1, r0 + plan.chamferStart + 1, -plan.chamferStart - 1))));
      }
      if (plan.chamferEnd > 0) {
        const r0 = rMaj - plan.chamferEnd;
        const ringOuter = frustum(rMaj + 1, -L - 1, rMaj + 1, -L + plan.chamferEnd + 1);
        rings.push(keep(ringOuter.subtract(frustum(Math.max(r0 - 1, 0.1), -L - 1, r0 + plan.chamferEnd + 1, -L + plan.chamferEnd + 1))));
      }
      if (rings.length) rod = keep(rod.subtract(keep(api.Manifold.union(rings))));
      result = keep(keep(api.Manifold.union([result, rod])).withPrecision(precision));
    }
    const status = result.status();
    if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this (${status}). Nothing was changed.`);
    const m = result.getMesh64();
    tris = withoutSlivers(m.vertProperties, m.numProp, m.triVerts);
    triangles = tris.length;
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
  const out = new Mesh();
  // Colours: faces keep theirs; the thread flanks take their neighbours'.
  if (tris.length) buildFromTriangles(out, tris, 1, paintTriangles(tris, capturePaint(comp)));
  const check = analyzeMesh(out);
  if (out.faces.size === 0 || !isWatertight(check) || out.validate().length > 0 || check.volume <= 0) {
    throw new Error(`The threaded result couldn't be rebuilt as a clean solid (details finer than ${TOL} mm?). Nothing was changed.`);
  }
  keepSoft(out, softSegs);

  // Swap the old solid for the threaded one, as Fillet does.
  const hadFaces = new Set([...mesh.edges.values()].filter((e) => e.faces.size > 0).map((e) => e.id));
  for (const f of comp) mesh.removeFace(f);
  copyGeometry(out, out.faces.values(), [], (p) => p, mesh);
  const ends = new Set<Vertex>();
  for (const e of [...mesh.edges.values()]) {
    if (e.faces.size > 0 || !hadFaces.has(e.id)) continue;
    ends.add(e.v0);
    ends.add(e.v1);
    mesh.removeEdge(e);
  }
  for (const v of ends) if (mesh.vertices.has(v.id)) mesh.healVertex(v);

  return {
    kind,
    label: plan.label,
    hand,
    clearance: plan.clearance,
    major: plan.major,
    minor: plan.minor,
    length: L,
    turns: L / P,
    volumeChange: check.volume - before,
    volume: check.volume,
    triangles,
  };
}

// ---- Mesh builders -----------------------------------------------------------------------

/**
 * A closed, watertight helical threaded solid in local coordinates (axis z), covering
 * at least [zLo, zHi] with full thread; trim it there. Outside that range it fades to a
 * plain cylinder of the profile's smallest radius and is closed by a cone to the axis.
 * `runout` fades the thread depth to nothing over `length` mm above zIn (internal: to the
 * minor bore; external: to the full major).
 */
export function threadSolidTriangles(
  knots: readonly { u: number; r: number }[],
  pitch: number,
  hand: Hand,
  segments: number,
  zLo: number,
  zHi: number,
  kind: ThreadKind,
  runout: { zIn: number; length: number } | null,
  toWorld: (x: number, y: number, z: number) => Vec3 = (x, y, z) => new Vec3(x, y, z),
): Triangle[] {
  const P = pitch;
  const K = knots.length;
  const N = segments;
  const h = hand === 'right' ? 1 : -1;
  const rMin = Math.min(...knots.map((k) => k.r));
  const rMax = Math.max(...knots.map((k) => k.r));
  const base = kind === 'internal' ? rMin : rMax;
  const k0 = K * (Math.floor(zLo / P) - 5);
  const k1 = K * (Math.ceil(zHi / P) + 5);
  const rows = k1 - k0 + 1;
  const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
  const fadeLo = zLo - 1.5 * P;
  const fadeHi = zHi + 1.5 * P;
  const pts: Vec3[] = [];
  const zs: number[] = [];
  for (let i = 0; i < N; i++) {
    const th = (2 * Math.PI * i) / N;
    const cos = Math.cos(th);
    const sin = Math.sin(th);
    for (let k = k0; k <= k1; k++) {
      const j = ((k % K) + K) % K;
      const s = knots[j]!.u + Math.floor(k / K) * P;
      const z = s + (h * P * i) / N;
      let r = knots[j]!.r;
      if (runout) r = base + (r - base) * clamp01((z - runout.zIn) / runout.length);
      const w = clamp01((z - fadeLo) / (0.75 * P)) * clamp01((fadeHi - z) / (0.75 * P));
      r = rMin + (r - rMin) * w;
      pts.push(toWorld(r * cos, r * sin, z));
      zs.push(z);
    }
  }
  const id = (i: number, k: number) => i * rows + (k - k0);
  const tri: [number, number, number][] = [];
  for (let i = 0; i < N; i++) {
    let j = i + 1;
    let shift = 0;
    if (j === N) {
      j = 0;
      shift = h * K; // one turn later the same helix is one pitch further along
    }
    for (let k = k0; k < k1; k++) {
      const kk = k + shift;
      if (kk < k0 || kk + 1 > k1) continue;
      const p = id(i, k);
      const q = id(j, kk);
      const r = id(j, kk + 1);
      const s = id(i, k + 1);
      tri.push([p, q, r], [p, r, s]);
    }
  }
  // Close both ends: a cone from each open boundary loop to a point on the axis.
  const half = new Set<string>();
  for (const [p, q, r] of tri) for (const [x, y] of [[p, q], [q, r], [r, p]] as const) half.add(`${x},${y}`);
  const zMid = (zLo + zHi) / 2;
  const zsMin = Math.min(...zs);
  const zsMax = Math.max(...zs);
  pts.push(toWorld(0, 0, zsMin - P), toWorld(0, 0, zsMax + P));
  const bottom = pts.length - 2;
  const top = pts.length - 1;
  const caps: [number, number, number][] = [];
  for (const [p, q, r] of tri) {
    for (const [x, y] of [[p, q], [q, r], [r, p]] as const) {
      if (half.has(`${y},${x}`)) continue;
      caps.push([y, x, (zs[x]! + zs[y]!) / 2 < zMid ? bottom : top]);
    }
  }
  return [...tri, ...caps].map(([p, q, r]) => [pts[p]!, pts[q]!, pts[r]!]);
}

/**
 * The kernel's triangles with needle slivers taken out. Where a flat end cuts the helical
 * grid the kernel can leave a triangle whose corner sits (almost) on its opposite side;
 * the rebuild drops such a triangle as degenerate, which would leave a crack. Instead
 * the neighbour across its long side is split at that corner and the sliver removed.
 */
export function withoutSlivers(props: ArrayLike<number>, numProp: number, triVerts: ArrayLike<number>): Triangle[] {
  const nv = props.length / numProp;
  const P: Vec3[] = [];
  for (let i = 0; i < nv; i++) P.push(new Vec3(props[i * numProp]!, props[i * numProp + 1]!, props[i * numProp + 2]!));
  const tris: ([number, number, number] | null)[] = [];
  for (let i = 0; i < triVerts.length; i += 3) tris.push([triVerts[i]!, triVerts[i + 1]!, triVerts[i + 2]!]);
  const byEdge = new Map<string, number>();
  const index = (t: number) => {
    const x = tris[t]!;
    for (let k = 0; k < 3; k++) byEdge.set(`${x[k]},${x[(k + 1) % 3]}`, t);
  };
  const unindex = (t: number) => {
    const x = tris[t]!;
    for (let k = 0; k < 3; k++) {
      const key = `${x[k]},${x[(k + 1) % 3]}`;
      if (byEdge.get(key) === t) byEdge.delete(key);
    }
  };
  tris.forEach((_, t) => index(t));
  const isSliver = (x: readonly number[]) => P[x[1]!]!.sub(P[x[0]!]!).cross(P[x[2]!]!.sub(P[x[0]!]!)).length() < TOL * TOL;
  const queue = tris.map((_, t) => t);
  let guard = tris.length * 4;
  while (queue.length && guard-- > 0) {
    const t = queue.pop()!;
    const x = tris[t];
    if (!x || !isSliver(x)) continue;
    // The long side (c → a) and the corner b near it.
    let k = 0;
    let longest = -1;
    for (let j = 0; j < 3; j++) {
      const l = P[x[j]!]!.distanceTo(P[x[(j + 1) % 3]!]!);
      if (l > longest) {
        longest = l;
        k = j;
      }
    }
    const c = x[k]!;
    const a = x[(k + 1) % 3]!;
    const b = x[(k + 2) % 3]!;
    if (P[b]!.distanceTo(P[a]!) < TOL || P[b]!.distanceTo(P[c]!) < TOL) continue; // collapses when welded: fine as is
    const n = byEdge.get(`${a},${c}`);
    if (n === undefined || n === t || !tris[n]) continue;
    const y = tris[n]!;
    const j = y.findIndex((v, i) => v === a && y[(i + 1) % 3] === c);
    const o = y[(j + 2) % 3]!;
    unindex(t);
    unindex(n);
    tris[t] = [a, b, o];
    tris[n] = [b, c, o];
    index(t);
    index(n);
    queue.push(t, n);
  }
  const out: Triangle[] = [];
  for (const x of tris) if (x) out.push([P[x[0]]!, P[x[1]]!, P[x[2]]!]);
  return out;
}

/** A closed frustum (cone/cylinder) along local z from radius r0 at z0 to r1 at z1. */
function frustumTriangles(r0: number, z0: number, r1: number, z1: number, n: number, toWorld: (x: number, y: number, z: number) => Vec3): Triangle[] {
  const [ra, za, rb, zb] = z0 < z1 ? [r0, z0, r1, z1] : [r1, z1, r0, z0];
  const lo: Vec3[] = [];
  const hi: Vec3[] = [];
  for (let i = 0; i < n; i++) {
    const t = (2 * Math.PI * i) / n;
    lo.push(toWorld(ra * Math.cos(t), ra * Math.sin(t), za));
    hi.push(toWorld(rb * Math.cos(t), rb * Math.sin(t), zb));
  }
  const cLo = toWorld(0, 0, za);
  const cHi = toWorld(0, 0, zb);
  const out: Triangle[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    out.push([lo[i]!, lo[j]!, hi[j]!], [lo[i]!, hi[j]!, hi[i]!], [cLo, lo[j]!, lo[i]!], [cHi, hi[i]!, hi[j]!]);
  }
  return out;
}

/** Indexed Manifold from triangles whose shared corners are the very same Vec3 objects or equal positions. */
function manifoldFromTriangles(api: ManifoldToplevel, tris: readonly Triangle[]): Manifold {
  const index = new Map<string, number>();
  const pos: number[] = [];
  const tv: number[] = [];
  for (const t of tris) {
    for (const p of t) {
      const key = `${p.x},${p.y},${p.z}`;
      let i = index.get(key);
      if (i === undefined) {
        i = index.size;
        index.set(key, i);
        pos.push(p.x, p.y, p.z);
      }
      tv.push(i);
    }
  }
  const m = new api.Manifold(new api.Mesh64({ numProp: 3, vertProperties: new Float64Array(pos), triVerts: new Uint32Array(tv) }));
  const status = m.status();
  if (status !== 'NoError') {
    m.delete();
    throw new Error(`The thread solid couldn't be built (${status}).`);
  }
  return m;
}

/** Edges lying along an edge that was soft/smooth before stay soft/smooth. */
function keepSoft(mesh: Mesh, segs: readonly [Vec3, Vec3][]): void {
  if (!segs.length) return;
  const on = (p: Vec3, [a, b]: readonly [Vec3, Vec3]) => {
    const ab = b.sub(a);
    const t = Math.max(0, Math.min(1, p.sub(a).dot(ab) / ab.lengthSq()));
    return p.distanceTo(a.addScaled(ab, t)) < TOL;
  };
  for (const e of mesh.edges.values()) {
    if (e.faces.size !== 2 || e.soft) continue;
    if (segs.some((s) => on(e.v0.pos, s) && on(e.v1.pos, s))) {
      e.soft = true;
      e.smooth = true;
    }
  }
}

/** A unit vector square to `a`, chosen the same way every time (so mating threads line up). */
export function perpendicular(a: Vec3): Vec3 {
  const ref = Math.abs(a.z) < 0.9 ? Vec3.Z : Vec3.X;
  return a.cross(ref).normalize();
}

function solve3x3(m: number[][], b: number[]): [number, number, number] | null {
  const det = (q: number[][]) =>
    q[0]![0]! * (q[1]![1]! * q[2]![2]! - q[1]![2]! * q[2]![1]!) -
    q[0]![1]! * (q[1]![0]! * q[2]![2]! - q[1]![2]! * q[2]![0]!) +
    q[0]![2]! * (q[1]![0]! * q[2]![1]! - q[1]![1]! * q[2]![0]!);
  const d = det(m);
  if (Math.abs(d) < 1e-12) return null;
  const col = (i: number) => m.map((row, r) => row.map((v, c) => (c === i ? b[r]! : v)));
  return [det(col(0)) / d, det(col(1)) / d, det(col(2)) / d];
}

// ---- Picking and typed sizes ---------------------------------------------------------------

/**
 * Reads a thread size: "M10" (coarse pitch), "M10x1.25", "M10 x 1.25", or a custom
 * "10x1.5" / "M7x1" (diameter x pitch, mm). Returns null when it isn't a thread size.
 */
export function parseThreadSize(text: string): { nominal: number; pitch: number } | string | null {
  const m = /^\s*(m)?\s*(\d+(?:\.\d+)?)\s*(?:[x×*]\s*(\d*\.?\d+))?\s*$/i.exec(text);
  if (!m || (!m[1] && !m[3])) return null;
  const nominal = Number(m[2]);
  const pitch = m[3] !== undefined ? Number(m[3]) : COARSE_PITCH[nominal];
  if (!(nominal > 0)) return 'The thread diameter must be more than zero.';
  if (pitch === undefined) return `There is no standard coarse pitch for M${fmt(nominal)}: type the pitch too, e.g. M${fmt(nominal)}x1.`;
  if (!(pitch > 0)) return 'The pitch must be more than zero.';
  return { nominal, pitch };
}

/**
 * The round wall picked by faces and/or edges: selected wall faces (one or all of
 * them), or a rim edge (whose end then is the start). Throws a readable error.
 */
export function resolveWall(mesh: Mesh, faces: readonly Face[], edges: readonly Edge[]): { wall: CylinderWall; end?: 'min' | 'max' } {
  if (faces.length) {
    const found = findCylinders(mesh, faces);
    if (found.length > 1) throw new Error(`That picks ${found.length} round holes or bosses; pick just one.`);
    if (found.length === 1) return { wall: found[0]! };
    for (const f of faces) {
      const w = cylinderFromFace(mesh, f);
      if (typeof w !== 'string') return { wall: w };
    }
  }
  for (const e of edges) {
    const r = cylinderFromEdge(mesh, e);
    if (typeof r !== 'string') return r;
  }
  if (!faces.length && !edges.length) {
    const all = findCylinders(mesh);
    if (all.length === 1) return { wall: all[0]! };
    if (all.length > 1) throw new Error(`There are ${all.length} round holes or bosses here; pick the wall or rim edge of one.`);
    throw new Error('There is no round hole or boss here to thread.');
  }
  throw new Error('That is not a round hole or boss: pick the curved wall of a hole (or boss), or its rim edge.');
}
