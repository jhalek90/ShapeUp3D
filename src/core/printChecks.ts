import { Vec3 } from './math';
import type { Triangle } from './stl';

// Printability analysis on world-space triangles (Print menu): wall thickness by
// ray casting, and overhangs for a print direction. Pure geometry, no three.js, so
// it runs in Node tests. Results are colored triangles for the viewport overlay.

// ---- Triangle BVH ------------------------------------------------------------------

/**
 * A bounding volume hierarchy over triangles (median split on the longest axis,
 * up to 4 triangles a leaf), stored in flat arrays for speed.
 */
export class TriangleBVH {
  /** Per triangle: a, edge1, edge2, normal (12 numbers). */
  private readonly tri: Float64Array;
  /** Per node: min xyz, max xyz. */
  private readonly box: Float64Array;
  /** Per node: right child (inner; the left one is node + 1) or first triangle (leaf), and count (0 = inner node). */
  private readonly start: Int32Array;
  private readonly count: Int32Array;
  private readonly order: Int32Array;
  private nodes = 0;

  constructor(readonly triangles: readonly Triangle[]) {
    const n = triangles.length;
    this.tri = new Float64Array(n * 12);
    const cent = new Float64Array(n * 3);
    const tmin = new Float64Array(n * 3);
    const tmax = new Float64Array(n * 3);
    triangles.forEach(([a, b, c], i) => {
      const e1 = b.sub(a);
      const e2 = c.sub(a);
      const nn = e1.cross(e2);
      const len = nn.length() || 1;
      this.tri.set([a.x, a.y, a.z, e1.x, e1.y, e1.z, e2.x, e2.y, e2.z, nn.x / len, nn.y / len, nn.z / len], i * 12);
      for (let k = 0; k < 3; k++) {
        const ax = k === 0 ? 'x' : k === 1 ? 'y' : 'z';
        tmin[i * 3 + k] = Math.min(a[ax], b[ax], c[ax]);
        tmax[i * 3 + k] = Math.max(a[ax], b[ax], c[ax]);
        cent[i * 3 + k] = (a[ax] + b[ax] + c[ax]) / 3;
      }
    });
    const maxNodes = 2 * n + 1;
    this.box = new Float64Array(maxNodes * 6);
    this.start = new Int32Array(maxNodes);
    this.count = new Int32Array(maxNodes);
    this.order = Int32Array.from({ length: n }, (_, i) => i);
    const build = (lo: number, hi: number): number => {
      const node = this.nodes++;
      const b = node * 6;
      this.box.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], b);
      for (let i = lo; i < hi; i++) {
        const t = this.order[i]!;
        for (let k = 0; k < 3; k++) {
          this.box[b + k] = Math.min(this.box[b + k]!, tmin[t * 3 + k]!);
          this.box[b + 3 + k] = Math.max(this.box[b + 3 + k]!, tmax[t * 3 + k]!);
        }
      }
      if (hi - lo <= 4) {
        this.start[node] = lo;
        this.count[node] = hi - lo;
        return node;
      }
      let axis = 0;
      let ext = -1;
      for (let k = 0; k < 3; k++) {
        const e = this.box[b + 3 + k]! - this.box[b + k]!;
        if (e > ext) [ext, axis] = [e, k];
      }
      const slice = Array.from(this.order.subarray(lo, hi)).sort((p, q) => cent[p * 3 + axis]! - cent[q * 3 + axis]!);
      this.order.set(slice, lo);
      const mid = (lo + hi) >> 1;
      this.count[node] = 0;
      build(lo, mid); // the left child is always node + 1
      this.start[node] = build(mid, hi);
      return node;
    };
    if (n > 0) build(0, n);
  }

  /** Normal of triangle i. */
  normal(i: number): Vec3 {
    const t = this.tri;
    return new Vec3(t[i * 12 + 9]!, t[i * 12 + 10]!, t[i * 12 + 11]!);
  }

  /**
   * Nearest hit along the ray (origin o, unit direction d) beyond tMin, counting
   * only triangles the ray leaves through (normal along d) when `exiting`.
   */
  raycast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tMin: number, exiting: boolean): { t: number; tri: number } | null {
    if (this.nodes === 0) return null;
    const ix = 1 / dx;
    const iy = 1 / dy;
    const iz = 1 / dz;
    let best = Infinity;
    let bestTri = -1;
    const stack = [0];
    const T = this.tri;
    while (stack.length) {
      const node = stack.pop()!;
      const b = node * 6;
      // Slab test.
      let t0 = (this.box[b]! - ox) * ix;
      let t1 = (this.box[b + 3]! - ox) * ix;
      let lo = Math.min(t0, t1);
      let hi = Math.max(t0, t1);
      t0 = (this.box[b + 1]! - oy) * iy;
      t1 = (this.box[b + 4]! - oy) * iy;
      lo = Math.max(lo, Math.min(t0, t1));
      hi = Math.min(hi, Math.max(t0, t1));
      t0 = (this.box[b + 2]! - oz) * iz;
      t1 = (this.box[b + 5]! - oz) * iz;
      lo = Math.max(lo, Math.min(t0, t1));
      hi = Math.min(hi, Math.max(t0, t1));
      if (!(hi >= Math.max(lo, 0)) || lo > best) continue;
      const cnt = this.count[node]!;
      if (cnt === 0) {
        stack.push(node + 1, this.start[node]!);
        continue;
      }
      for (let k = this.start[node]!, end = k + cnt; k < end; k++) {
        const i = this.order[k]!;
        const p = i * 12;
        if (exiting && T[p + 9]! * dx + T[p + 10]! * dy + T[p + 11]! * dz <= 1e-9) continue;
        // Möller–Trumbore.
        const e1x = T[p + 3]!, e1y = T[p + 4]!, e1z = T[p + 5]!;
        const e2x = T[p + 6]!, e2y = T[p + 7]!, e2z = T[p + 8]!;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-14) continue;
        const inv = 1 / det;
        const sx = ox - T[p]!, sy = oy - T[p + 1]!, sz = oz - T[p + 2]!;
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < -1e-9 || u + v > 1 + 1e-9) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > tMin && t < best) {
          best = t;
          bestTri = i;
        }
      } // prettier-ignore
    }
    return bestTri < 0 ? null : { t: best, tri: bestTri };
  }
}

// ---- Wall thickness ----------------------------------------------------------------

/** Common thresholds: walls a 0.4 mm nozzle prints as 2 or 3 perimeters. */
export const WALL_PRESETS = [
  { label: '0.8 mm (0.4 mm nozzle, 2 walls)', value: 0.8 },
  { label: '1.2 mm (0.4 mm nozzle, 3 walls)', value: 1.2 },
] as const;
export const DEFAULT_WALL_THRESHOLD = 1.2;

/** Most sample points a check casts (finer sampling on small parts, coarser on big ones). */
const MAX_SAMPLES = 120_000;

export interface WallReport {
  /** Thinnest wall found, mm (Infinity if no ray hit anything). */
  thinnest: number;
  /** Where it was measured: the surface point and the point straight across. */
  from: Vec3 | null;
  to: Vec3 | null;
  /** Sample patches thinner than the threshold (world triangles), with their thickness. */
  thin: { tri: Triangle; thickness: number }[];
  /** Area thinner than the threshold, and the total surface area, mm². */
  thinArea: number;
  totalArea: number;
  samples: number;
  threshold: number;
  /** Time taken, ms. */
  ms: number;
}

/**
 * Wall thickness of a closed solid: from sample points spread over the surface, a
 * ray goes straight in (against the face normal) to where it leaves the material
 * again; that distance is the wall there. Patches thinner than `threshold` are
 * reported. Each triangle is split into patches about `spacing` across (by default
 * the threshold, or coarser if that would mean more than MAX_SAMPLES rays).
 */
export function wallThickness(triangles: readonly Triangle[], threshold = DEFAULT_WALL_THRESHOLD, spacing?: number): WallReport {
  const t0 = performance.now();
  const tris = triangles.filter(([a, b, c]) => b.sub(a).cross(c.sub(a)).length() > 1e-12);
  const bvh = new TriangleBVH(tris);
  const areaOf = ([a, b, c]: Triangle) => b.sub(a).cross(c.sub(a)).length() / 2;
  const totalArea = tris.reduce((s, t) => s + areaOf(t), 0);
  // Patch edge so the sample count stays bounded: k² patches of a triangle with longest edge e.
  let step = spacing ?? Math.max(threshold, 1e-3);
  const count = (s: number) => tris.reduce((n, [a, b, c]) => n + Math.ceil(Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a)) / s) ** 2, 0);
  while (count(step) > MAX_SAMPLES) step *= 1.5;

  let scale = 1;
  for (const t of tris) for (const p of t) scale = Math.max(scale, Math.abs(p.x), Math.abs(p.y), Math.abs(p.z));
  const eps = scale * 1e-9;

  const report: WallReport = { thinnest: Infinity, from: null, to: null, thin: [], thinArea: 0, totalArea, samples: 0, threshold, ms: 0 };
  tris.forEach((t, i) => {
    const n = bvh.normal(i);
    const [a, b, c] = t;
    const k = Math.max(1, Math.ceil(Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a)) / step));
    for (const patch of subdivide(a, b, c, k)) {
      const [p, q, r] = patch;
      const o = new Vec3((p.x + q.x + r.x) / 3, (p.y + q.y + r.y) / 3, (p.z + q.z + r.z) / 3);
      report.samples++;
      const hit = bvh.raycast(o.x, o.y, o.z, -n.x, -n.y, -n.z, eps, true);
      if (!hit) continue;
      if (hit.t < report.thinnest) {
        report.thinnest = hit.t;
        report.from = o;
        report.to = o.addScaled(n, -hit.t);
      }
      if (hit.t < threshold) {
        report.thin.push({ tri: patch, thickness: hit.t });
        report.thinArea += areaOf(patch);
      }
    }
  });
  report.ms = performance.now() - t0;
  return report;
}

/** Splits a triangle into k² similar patches. */
function subdivide(a: Vec3, b: Vec3, c: Vec3, k: number): Triangle[] {
  if (k === 1) return [[a, b, c]];
  const at = (i: number, j: number) => a.addScaled(b.sub(a), i / k).addScaled(c.sub(a), j / k);
  const out: Triangle[] = [];
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k - i; j++) {
      out.push([at(i, j), at(i + 1, j), at(i, j + 1)]);
      if (i + j < k - 1) out.push([at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
    }
  }
  return out;
}

// ---- Overhangs ---------------------------------------------------------------------

export const DEFAULT_OVERHANG_ANGLE = 45;

/** The six axis directions a part can be printed in ("up" during printing). */
export const AXIS_DIRECTIONS: { label: string; up: Vec3 }[] = [
  { label: '+Z up', up: new Vec3(0, 0, 1) },
  { label: '−Z up (flipped)', up: new Vec3(0, 0, -1) },
  { label: '+X up', up: new Vec3(1, 0, 0) },
  { label: '−X up', up: new Vec3(-1, 0, 0) },
  { label: '+Y up', up: new Vec3(0, 1, 0) },
  { label: '−Y up', up: new Vec3(0, -1, 0) },
];

export interface OverhangReport {
  up: Vec3;
  /** Faces steeper than the limit that don't rest on the bed (they need support). */
  overhang: Triangle[];
  overhangArea: number;
  /** Faces flat on the bed. */
  bed: Triangle[];
  bedArea: number;
  /** Separate flat patches on the bed. */
  bedFaces: number;
  /** Downward faces beyond the limit in total, bed contact included, mm². */
  downwardArea: number;
  angle: number;
}

/**
 * Overhangs for printing with `up` pointing up: a face leaning out more than
 * `angle` degrees from vertical (default 45°) needs support, unless it lies flat
 * on the bed (the lowest level). A wall is 0°, a ceiling 90°.
 */
export function overhangs(triangles: readonly Triangle[], up: Vec3, angle = DEFAULT_OVERHANG_ANGLE): OverhangReport {
  const u = up.normalize();
  const limit = Math.sin((Math.max(0, Math.min(90, angle)) * Math.PI) / 180);
  let low = Infinity;
  let high = -Infinity;
  for (const t of triangles) for (const p of t) {
    low = Math.min(low, p.dot(u));
    high = Math.max(high, p.dot(u));
  } // prettier-ignore
  const flatTol = Math.max(1e-3, (high - low) * 1e-6);
  const r: OverhangReport = { up: u, overhang: [], overhangArea: 0, bed: [], bedArea: 0, bedFaces: 0, downwardArea: 0, angle };
  for (const t of triangles) {
    const [a, b, c] = t;
    const cr = b.sub(a).cross(c.sub(a));
    const area = cr.length() / 2;
    if (area < 1e-12) continue;
    const down = -cr.normalize().dot(u); // sin of the overhang angle
    const onBed = down > 0.9998 && t.every((p) => p.dot(u) - low <= flatTol); // within ~1° of flat
    if (onBed) {
      r.bed.push(t);
      r.bedArea += area;
    }
    // A strict limit of 0° still leaves walls alone.
    if (down > limit + 1e-9 && down > 1e-6) {
      r.downwardArea += area;
      if (!onBed) {
        r.overhang.push(t);
        r.overhangArea += area;
      }
    }
  }
  r.bedFaces = countPatches(r.bed);
  return r;
}

/** Number of edge-connected patches among the triangles (welded by position). */
function countPatches(tris: readonly Triangle[]): number {
  const key = (p: Vec3) => `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)},${Math.round(p.z * 1e4)}`;
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  for (const t of tris) for (const p of t) if (!parent.has(key(p))) parent.set(key(p), key(p));
  for (const [a, b, c] of tris) {
    parent.set(find(key(b)), find(key(a)));
    parent.set(find(key(c)), find(key(a)));
  }
  return new Set(tris.map((t) => find(key(t[0])))).size;
}

export interface OrientationChoice {
  label: string;
  up: Vec3;
  overhangArea: number;
  bedArea: number;
  bedFaces: number;
}

/**
 * Ranks the six axis orientations: least area needing support first; nearly equal
 * ones (within 1% of the surface) by the most area flat on the bed.
 */
export function rankOrientations(triangles: readonly Triangle[], angle = DEFAULT_OVERHANG_ANGLE): OrientationChoice[] {
  let total = 0;
  for (const [a, b, c] of triangles) total += b.sub(a).cross(c.sub(a)).length() / 2;
  const slack = Math.max(0.5, total * 0.01);
  const all = AXIS_DIRECTIONS.map(({ label, up }) => {
    const r = overhangs(triangles, up, angle);
    return { label, up, overhangArea: r.overhangArea, bedArea: r.bedArea, bedFaces: r.bedFaces };
  });
  return all.sort((p, q) => (Math.abs(p.overhangArea - q.overhangArea) > slack ? p.overhangArea - q.overhangArea : q.bedArea - p.bedArea));
}
