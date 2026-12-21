import { faceComponents, isClosedComponent } from '../core/followme';
import { buildFromTriangles } from '../core/importMesh';
import { capturePaint, paintTriangles } from '../core/paintTransfer';
import { PlaneProjector, TOL, Vec3, type Vec2 } from '../core/math';
import { Mesh, type Edge, type Face, type Vertex } from '../core/Mesh';
import type { Model } from '../core/Model';
import { analyzeMesh, edgeDirection, isWatertight } from '../core/solid';
import type { Triangle } from '../core/stl';
import { copyGeometry } from '../core/transform';
import { meshToManifold, trianglesOf } from './booleans';
import type { ManifoldToplevel } from './manifold';

// Fillet and Chamfer for the edges of solids, done in the Manifold kernel.
//
// Each picked edge lies between two planar faces F1 and F2. Its cross-section is
// worked out in the plane across the edge: setback points T1 and T2 on the two faces,
// and between them a straight bevel (chamfer) or a circular arc tangent to both faces
// (fillet, the arc a rolling ball would leave). That section, run along the edge,
// is a prism:
// - convex edge (material between the faces): the prism is cut away;
// - concave edge (an inside corner): the prism is added.
// The prism ends at each end vertex on the plane of the face the edge runs into, so a
// fillet stops cleanly at the end of a chain or against a wall. Where several picked
// edges meet, the prisms overlap and the kernel intersects them: chamfers meet in a
// mitre (the bevel faces run on until they meet), fillets meet like mitred mouldings.
// Where exactly three filleted edges meet at a corner with three faces (a box corner,
// all convex or all concave), a spherical corner patch is added: the rolling-ball
// corner.
// Sizes are checked first: the setback strips must fit inside each neighbouring face
// (no strip may run past the face's other edges or into another strip). Because
// the booleans run in Manifold the result is always a closed solid; it comes back
// through the STL-import path like the other solid tools (curve ids are lost; soft
// and smooth edges are kept, and the rounded surface is made soft and smooth).

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

export type EdgeTreatmentKind = 'fillet' | 'chamfer';

export interface EdgeTreatmentOptions {
  kind: EdgeTreatmentKind;
  /** Fillet radius or chamfer distance (setback along each face), mm. */
  size: number;
  /** Fillet: straight segments across each arc. */
  segments: number;
}

export interface EdgeTreatmentResult {
  edges: number;
  /** Volume after minus volume before (negative when material was removed), mm³. */
  volumeChange: number;
}

export const DEFAULT_FILLET_SEGMENTS = 8;
export const KIND_NAMES: Record<EdgeTreatmentKind, string> = { fillet: 'Fillet', chamfer: 'Chamfer' };

/** Thrown when the size doesn't fit the faces next to the edges; carries the largest size that does. */
export class SizeTooLargeError extends Error {
  constructor(
    message: string,
    readonly maxSize: number,
  ) {
    super(message);
  }
}

/** Edges whose faces meet at less than this (nearly flat) are not rounded. */
const FLAT_DEGREES = 1;
/** How far the cutting prisms reach past the faces they cut, so no skin is left. */
const LEAD = 0.05;

// ---- Which edges -------------------------------------------------------------------

function isFlat(e: Edge): boolean {
  if (e.faces.size !== 2) return false;
  const [a, b] = [...e.faces] as [Face, Face];
  return a.normal.dot(b.normal) > Math.cos((FLAT_DEGREES * Math.PI) / 180);
}

/** The sharp edges of a mesh: between two faces, not soft/smooth/hidden, not flat. */
export function sharpEdges(mesh: Mesh): Edge[] {
  return [...mesh.edges.values()].filter((e) => e.faces.size === 2 && !e.soft && !e.smooth && !e.hidden && !isFlat(e));
}

/** Edges picked by a selection: the edges themselves, plus the sharp edges around selected faces. */
export function edgesFromSelection(mesh: Mesh, faces: readonly Face[], edges: readonly Edge[]): Edge[] {
  const out = new Set(edges);
  for (const f of faces) for (const e of mesh.faceEdges(f)) if (!e.soft && !e.smooth && e.faces.size === 2 && !isFlat(e)) out.add(e);
  return [...out];
}

// ---- Edge geometry ---------------------------------------------------------------

interface EdgeGeom {
  edge: Edge;
  /** F1 runs a → b along the edge; F2 the other way. */
  f1: Face;
  f2: Face;
  a: Vertex;
  b: Vertex;
  d: Vec3;
  /** In-face directions away from the edge. */
  u1: Vec3;
  u2: Vec3;
  /** Normals of the two faces pointing into the wedge between them (into the material on a convex edge). */
  m1: Vec3;
  m2: Vec3;
  /** Opening angle of the wedge. */
  alpha: number;
  convex: boolean;
  /** Setback along each face per unit of size. */
  k: number;
}

function edgeGeom(e: Edge, kind: EdgeTreatmentKind): EdgeGeom | string {
  if (e.faces.size !== 2) return 'Only edges between two faces of a solid can be rounded or bevelled; free and open edges are left alone.';
  const [fa, fb] = [...e.faces] as [Face, Face];
  const [f1, f2] = edgeDirection(fa, e) === 1 ? [fa, fb] : [fb, fa];
  const a = e.v0; // F1 runs v0 → v1 (edgeDirection 1)
  const b = e.v1;
  const d = b.pos.sub(a.pos).normalize();
  const u1 = f1.normal.cross(d).normalize();
  const u2 = f2.normal.cross(d.negate()).normalize();
  const cos = Math.max(-1, Math.min(1, u1.dot(u2)));
  const alpha = Math.acos(cos);
  if (alpha > Math.PI - (FLAT_DEGREES * Math.PI) / 180) return 'An edge between two faces that are (nearly) flat with each other has nothing to round.';
  const m1 = u2.sub(u1.scale(cos)).normalize();
  const m2 = u1.sub(u2.scale(cos)).normalize();
  const convex = u1.dot(f2.normal) < 0;
  const k = kind === 'chamfer' ? 1 : 1 / Math.tan(alpha / 2);
  return { edge: e, f1, f2, a, b, d, u1, u2, m1, m2, alpha, convex, k };
}

function slerp(p: Vec3, q: Vec3, t: number): Vec3 {
  const w = Math.acos(Math.max(-1, Math.min(1, p.dot(q))));
  if (w < 1e-9) return p;
  const s = Math.sin(w);
  return p.scale(Math.sin((1 - t) * w) / s).add(q.scale(Math.sin(t * w) / s));
}

/** The rounded/bevelled points from T1 to T2 for the edge's section through `at`. */
function profilePoints(g: EdgeGeom, at: Vec3, opts: EdgeTreatmentOptions): Vec3[] {
  const t = g.k * opts.size;
  const t1 = at.addScaled(g.u1, t);
  const t2 = at.addScaled(g.u2, t);
  if (opts.kind === 'chamfer') return [t1, t2];
  const r = opts.size;
  const c = t1.addScaled(g.m1, r);
  const out: Vec3[] = [];
  const n = Math.max(1, opts.segments);
  for (let i = 0; i <= n; i++) out.push(c.add(slerp(g.m1.negate(), g.m2.negate(), i / n).scale(r)));
  return out;
}

/** The prism's section: the profile, with a lead past both faces and the edge, outside the wedge. */
function sectionPoints(g: EdgeGeom, at: Vec3, opts: EdgeTreatmentOptions, lead: number): Vec3[] {
  const prof = profilePoints(g, at, opts);
  const apexScale = lead / Math.max(1 - Math.cos(g.alpha), 0.05);
  return [
    prof[0]!.addScaled(g.m1, -lead),
    ...prof,
    prof[prof.length - 1]!.addScaled(g.m2, -lead),
    at.add(g.m1.add(g.m2).scale(-apexScale)),
  ];
}

interface EndCap {
  point: Vec3;
  normal: Vec3;
  /** Extra length past the cap plane (into air when cutting, into material when adding). */
  lead: number;
}

/**
 * The face edge g runs into at vertex v (the one most across it), or null when there
 * is none or it only glances off (less than 30° across, e.g. the first facet of a
 * fillet the edge ends at): then the prism stops square at v.
 */
function capFace(g: EdgeGeom, v: Vertex): Face | null {
  const out = v === g.b ? g.d : g.d.negate();
  let best: Face | null = null;
  let bestDot = 0;
  for (const e of v.edges) {
    for (const f of e.faces) {
      if (f === g.f1 || f === g.f2) continue;
      const dot = Math.abs(f.normal.dot(out));
      if (dot > bestDot) {
        bestDot = dot;
        best = f;
      }
    }
  }
  return best && bestDot >= 0.5 ? best : null;
}

/** Where the prism for edge g ends at vertex v: on the plane of the face the edge runs into. */
function endCap(g: EdgeGeom, v: Vertex, lead: number): EndCap {
  const out = v === g.b ? g.d : g.d.negate();
  const best = capFace(g, v);
  if (!best) return { point: v.pos, normal: out, lead: 0 };
  const beyondAir = best.normal.dot(out) > 0;
  // Cutting: run on into air (nothing more to remove there). Adding: run on into material (nothing to add).
  const runOn = g.convex ? beyondAir : !beyondAir;
  return { point: v.pos, normal: best.normal, lead: runOn ? lead : 0 };
}

// ---- Size check ---------------------------------------------------------------------

/**
 * True if every face next to the picked edges still has room: each setback strip
 * (the band of the face the rounding uses) must stay inside its face and not run
 * into another strip. Done by insetting each loop's edges by their setbacks and
 * checking nothing flips over or crosses.
 */
function sizeFits(geoms: readonly EdgeGeom[], size: number): boolean {
  const setbacks = new Map<Face, Map<Edge, number>>();
  const geomOf = new Map(geoms.map((g) => [g.edge, g]));
  /** A picked edge that stops square at v (see capFace). */
  const square = (e: Edge | undefined, v: Vertex) => {
    const g = e && geomOf.get(e);
    return !!g && capFace(g, v) === null;
  };
  for (const g of geoms) {
    for (const f of [g.f1, g.f2]) {
      let m = setbacks.get(f);
      if (!m) setbacks.set(f, (m = new Map()));
      m.set(g.edge, g.k * size);
    }
  }
  for (const [face, sb] of setbacks) {
    const proj = new PlaneProjector(face.plane);
    const segs: { p: Vec2; q: Vec2; loop: number; idx: number; n: number }[] = [];
    let loopNo = 0;
    for (const loop of face.loops) {
      const m = loop.length;
      const pts = loop.map((v) => proj.to2D(v.pos));
      const lines = pts.map((p, i) => {
        const q = pts[(i + 1) % m]!;
        const dx = q.x - p.x;
        const dy = q.y - p.y;
        const len = Math.hypot(dx, dy);
        const e = edgeOf(loop[i]!, loop[(i + 1) % m]!);
        const t = (e && sb.get(e)) ?? 0;
        // Into the face = left of the loop direction around the normal (outer loops run
        // counter-clockwise, holes clockwise), worked out in 3D so the 2D handedness doesn't matter.
        const a3 = loop[i]!.pos;
        const in3 = face.normal.cross(loop[(i + 1) % m]!.pos.sub(a3)).normalize();
        const tip = proj.to2D(a3.add(in3));
        const nx = tip.x - p.x;
        const ny = tip.y - p.y;
        return { p: { x: p.x + nx * t, y: p.y + ny * t }, dx: dx / len, dy: dy / len, len, t, nx, ny, e };
      });
      /** Unpicked edges next to a picked edge that stops square: the strip ends across them, not along them. */
      const passed = new Set<number>();
      const inset: Vec2[][] = []; // new points at the start of each edge (one or two)
      for (let i = 0; i < m; i++) {
        const prev = lines[(i - 1 + m) % m]!;
        const cur = lines[i]!;
        const v = loop[i]!;
        if ((prev.t > 0) !== (cur.t > 0) && square(prev.t > 0 ? prev.e : cur.e, v)) {
          const sel = prev.t > 0 ? prev : cur;
          inset.push([{ x: pts[i]!.x + sel.nx * sel.t, y: pts[i]!.y + sel.ny * sel.t }]);
          passed.add(prev.t > 0 ? i : (i - 1 + m) % m);
          continue;
        }
        const cross = prev.dx * cur.dy - prev.dy * cur.dx;
        if (Math.abs(cross) < 1e-9) {
          // Straight through: a step if the setbacks differ.
          const v = pts[i]!;
          inset.push(prev.t === cur.t ? [cur.p] : [{ x: v.x + prev.nx * prev.t, y: v.y + prev.ny * prev.t }, { x: v.x + cur.nx * cur.t, y: v.y + cur.ny * cur.t }]);
          continue;
        }
        // Intersection of prev's inset line with cur's.
        const s = ((cur.p.x - prev.p.x) * cur.dy - (cur.p.y - prev.p.y) * cur.dx) / cross;
        inset.push([{ x: prev.p.x + prev.dx * s, y: prev.p.y + prev.dy * s }]);
      }
      for (let i = 0; i < m; i++) {
        const cur = lines[i]!;
        const start = inset[i]!.at(-1)!;
        const end = inset[(i + 1) % m]![0]!;
        // An edge whose inset turned around (or shrank to nothing) means the strips overran.
        const along = (end.x - start.x) * cur.dx + (end.y - start.y) * cur.dy;
        if (!passed.has(i) && (cur.t > 0 || lines[(i - 1 + m) % m]!.t > 0 || lines[(i + 1) % m]!.t > 0)) {
          if (along < Math.min(TOL, cur.len * 1e-6)) return false;
        }
        segs.push({ p: start, q: end, loop: loopNo, idx: i, n: m });
        if (inset[i]!.length === 2) segs.push({ p: inset[i]![0]!, q: inset[i]![1]!, loop: loopNo, idx: i - 0.5, n: m });
      }
      loopNo++;
    }
    // No two inset segments may cross (apart from neighbours sharing an end).
    for (let i = 0; i < segs.length; i++) {
      for (let j = i + 1; j < segs.length; j++) {
        const A = segs[i]!;
        const B = segs[j]!;
        if (A.loop === B.loop) {
          const gap = Math.abs(A.idx - B.idx);
          if (gap <= 1 || gap >= A.n - 1) continue;
        }
        if (segmentsCross(A.p, A.q, B.p, B.q)) return false;
      }
    }
  }
  return true;
}

function edgeOf(a: Vertex, b: Vertex): Edge | undefined {
  for (const e of a.edges) if (e.has(b)) return e;
  return undefined;
}

function segmentsCross(p: Vec2, q: Vec2, r: Vec2, s: Vec2): boolean {
  const o = (a: Vec2, b: Vec2, c: Vec2) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const d1 = o(r, s, p);
  const d2 = o(r, s, q);
  const d3 = o(p, q, r);
  const d4 = o(p, q, s);
  const eps = 1e-12;
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

/** The largest size (to 3 significant figures, rounded down) that fits; 0 if none. */
function largestFit(geoms: readonly EdgeGeom[], tooBig: number): number {
  let lo = 0;
  let hi = tooBig;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (sizeFits(geoms, mid)) lo = mid;
    else hi = mid;
  }
  if (lo <= 0) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(lo)) - 2);
  return Number((Math.floor(lo / p) * p).toPrecision(3));
}

// ---- Building the cutting and filling pieces -------------------------------------

/** A closed prism: `sec` (planar section, last point an apex every other point can see) run from cap to cap along d. */
function prismTriangles(sec: readonly Vec3[], d: Vec3, start: EndCap, end: EndCap): Triangle[] {
  const onto = (p: Vec3, cap: EndCap, sign: number) => {
    const s = cap.point.sub(p).dot(cap.normal) / d.dot(cap.normal);
    return p.addScaled(d, s + sign * cap.lead);
  };
  const S0 = sec.map((p) => onto(p, start, -1));
  const S1 = sec.map((p) => onto(p, end, 1));
  const m = sec.length;
  const tris: Triangle[] = [];
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    tris.push([S0[i]!, S0[j]!, S1[j]!], [S0[i]!, S1[j]!, S1[i]!]);
  }
  for (let i = 0; i < m - 2; i++) {
    tris.push([S0[m - 1]!, S0[i + 1]!, S0[i]!], [S1[m - 1]!, S1[i]!, S1[i + 1]!]);
  }
  const vol = tris.reduce((sum, [p, q, r]) => sum + p.dot(q.cross(r)) / 6, 0);
  return vol < 0 ? tris.map(([p, q, r]) => [p, r, q] as Triangle) : tris;
}

function manifoldFromTriangles(api: ManifoldToplevel, tris: readonly Triangle[]): Manifold {
  const index = new Map<string, number>();
  const pos: number[] = [];
  const tri: number[] = [];
  for (const t of tris) {
    for (const p of t) {
      const key = `${p.x},${p.y},${p.z}`;
      let i = index.get(key);
      if (i === undefined) {
        i = index.size;
        index.set(key, i);
        pos.push(p.x, p.y, p.z);
      }
      tri.push(i);
    }
  }
  return new api.Manifold(new api.Mesh64({ numProp: 3, vertProperties: new Float64Array(pos), triVerts: new Uint32Array(tri) }));
}

/** The point on all three planes n_i · x = k_i. */
function solve3(n: readonly Vec3[], k: readonly number[]): Vec3 | null {
  const [a, b, c] = n as [Vec3, Vec3, Vec3];
  const det = a.dot(b.cross(c));
  if (Math.abs(det) < 1e-9) return null;
  return b.cross(c).scale(k[0]!).add(c.cross(a).scale(k[1]!)).add(a.cross(b).scale(k[2]!)).scale(1 / det);
}

interface Corner {
  center: Vec3;
  radius: number;
  convex: boolean;
  block: Vec3[];
  sector: Vec3[];
}

/** Rolling-ball corners: vertices where exactly three filleted edges (all convex or all concave) meet three faces. */
function ballCorners(geoms: readonly EdgeGeom[], opts: EdgeTreatmentOptions, lead: number): Corner[] {
  if (opts.kind !== 'fillet') return [];
  const byEdge = new Map(geoms.map((g) => [g.edge, g]));
  const out: Corner[] = [];
  const seen = new Set<Vertex>();
  for (const g of geoms) {
    for (const v of [g.a, g.b]) {
      if (seen.has(v)) continue;
      seen.add(v);
      if (v.edges.size !== 3) continue;
      const gs = [...v.edges].map((e) => byEdge.get(e));
      if (gs.some((x) => !x)) continue;
      const three = gs as EdgeGeom[];
      if (!three.every((x) => x.convex === g.convex)) continue;
      const faces = [...new Set(three.flatMap((x) => [x.f1, x.f2]))];
      if (faces.length !== 3) continue;
      const r = opts.size;
      const sigma = g.convex ? -1 : 1; // the ball's centre sits on the wedge side of every face
      const ns = faces.map((f) => f.normal);
      const ks = ns.map((n) => n.dot(v.pos));
      const c = solve3(ns, ks.map((k) => k + sigma * r));
      const vOut = solve3(ns, ks.map((k) => k - sigma * lead));
      if (!c || !vOut) continue;
      const block: Vec3[] = [c, vOut];
      const dirs = ns.map((n) => n.scale(-sigma)); // centre → tangent point on each face
      for (let i = 0; i < 3; i++) block.push(c.add(dirs[i]!.scale(r + lead)));
      for (const x of three) {
        const w = x.edge.other(v).pos.sub(v.pos).normalize();
        const i1 = faces.indexOf(x.f1);
        const i2 = faces.indexOf(x.f2);
        const p = solve3([ns[i1]!, ns[i2]!, w], [ks[i1]! - sigma * lead, ks[i2]! - sigma * lead, w.dot(c)]);
        if (p) block.push(p);
      }
      // Spherical triangle between the three tangent points, its sides matching the edges' arcs.
      const n = Math.max(1, opts.segments);
      const om = (i: number, j: number) => Math.acos(Math.max(-1, Math.min(1, dirs[i]!.dot(dirs[j]!))));
      const O = [
        [0, om(0, 1), om(0, 2)],
        [om(1, 0), 0, om(1, 2)],
        [om(2, 0), om(2, 1), 0],
      ];
      const sector: Vec3[] = [c];
      for (let i = 0; i <= n; i++) {
        for (let j = 0; i + j <= n; j++) {
          const bs = [i / n, j / n, (n - i - j) / n];
          let dir = new Vec3();
          for (let m = 0; m < 3; m++) {
            if (bs[m] === 0) continue;
            const others = [0, 1, 2].filter((x) => x !== m);
            const wsum = bs[others[0]!]! + bs[others[1]!]!;
            const omega = wsum === 0 ? 0 : (bs[others[0]!]! * O[m]![others[0]!]! + bs[others[1]!]! * O[m]![others[1]!]!) / wsum;
            const w = omega === 0 ? 1 : Math.sin(bs[m]! * omega);
            dir = dir.addScaled(dirs[m]!, w);
          }
          sector.push(c.add(dir.normalize().scale(r)));
        }
      }
      out.push({ center: c, radius: r, convex: g.convex, block, sector });
    }
  }
  return out;
}

// ---- The operation ------------------------------------------------------------------

/**
 * Fillets or chamfers the given edges of `mesh` (run inside model.transact). Throws a
 * readable error, leaving the mesh unchanged, when it can't be done.
 */
export function treatEdges(api: ManifoldToplevel, mesh: Mesh, edgeIds: readonly number[], opts: EdgeTreatmentOptions): EdgeTreatmentResult {
  const name = opts.kind === 'fillet' ? 'radius' : 'distance';
  if (!(opts.size > 0) || !Number.isFinite(opts.size)) throw new Error(`The ${name} must be more than zero.`);
  const edges = [...new Set(edgeIds)].map((id) => mesh.edges.get(id)).filter((e): e is Edge => !!e);
  if (edges.length === 0) throw new Error('Pick the edges to round: select edges, a face (its edges) or a solid group (all its sharp edges).');
  if (edges.some((e) => e.faces.size !== 2)) {
    throw new Error('Only edges between two faces of a solid can be rounded or bevelled; free and open edges are left alone.');
  }
  const components = faceComponents(mesh);
  const compOf = new Map<Face, Set<Face>>();
  for (const c of components) for (const f of c) compOf.set(f, c);
  const byComp = new Map<Set<Face>, EdgeGeom[]>();
  for (const e of edges) {
    const comp = compOf.get([...e.faces][0]!)!;
    if (!byComp.has(comp)) {
      if (!isClosedComponent(mesh, comp)) throw new Error("These edges aren't on a closed solid (Solid Inspector can show why). Fillet and Chamfer only work on solids.");
      byComp.set(comp, []);
    }
    const g = edgeGeom(e, opts.kind);
    if (typeof g === 'string') throw new Error(g);
    byComp.get(comp)!.push(g);
  }
  const all = [...byComp.values()].flat();
  if (!sizeFits(all, opts.size)) {
    const max = largestFit(all, opts.size);
    throw new SizeTooLargeError(
      `The ${name} is too large for the faces next to these edges (the rounding would run past a face's other edges).` +
        (max > 0 ? ` The largest that fits is about ${max} mm.` : ''),
      max,
    );
  }

  const lead = Math.min(LEAD, opts.size * 0.25);
  let scale = 1;
  for (const v of mesh.vertices.values()) scale = Math.max(scale, Math.abs(v.pos.x), Math.abs(v.pos.y), Math.abs(v.pos.z));
  const precision = Math.max(TOL / (scale + opts.size), api.MIN_RELATIVE_PRECISION);

  let volumeChange = 0;
  const hadFaces = new Set([...mesh.edges.values()].filter((e) => e.faces.size > 0).map((e) => e.id));
  const results: Mesh[] = [];
  const oldFaces: Face[] = [];
  for (const [comp, geoms] of byComp) {
    const body = new Mesh();
    copyGeometry(mesh, comp, [], (p) => p, body);
    const before = analyzeMesh(body).volume;
    const softSegs: [Vec3, Vec3][] = [];
    for (const e of body.edges.values()) if (e.soft || e.smooth) softSegs.push([e.v0.pos, e.v1.pos]);
    const corners = ballCorners(geoms, opts, lead);

    const owned: Manifold[] = [];
    const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
    let tris: Triangle[];
    try {
      const cut: Manifold[] = [];
      const add: Manifold[] = [];
      for (const g of geoms) {
        const sec = sectionPoints(g, g.a.pos, opts, lead);
        const piece = keep(manifoldFromTriangles(api, prismTriangles(sec, g.d, endCap(g, g.a, lead), endCap(g, g.b, lead))));
        (g.convex ? cut : add).push(piece);
      }
      for (const c of corners) {
        const block = keep(api.Manifold.hull(c.block.map((p) => p.toArray())));
        const ball = keep(api.Manifold.hull(c.sector.map((p) => p.toArray())));
        (c.convex ? cut : add).push(keep(block.subtract(ball)));
      }
      let result = keep(keep(meshToManifold(api, body, 'The solid')).withPrecision(precision));
      if (add.length) result = keep(keep(api.Manifold.union([result, ...add])).withPrecision(precision));
      if (cut.length) result = keep(result.subtract(keep(api.Manifold.union(cut))));
      const status = result.status();
      if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this (${status}). Nothing was changed.`);
      const m = result.getMesh64();
      tris = trianglesOf(m.vertProperties, m.numProp, m.triVerts);
    } finally {
      for (const m of new Set(owned)) m.delete();
    }
    const out = new Mesh();
    // Colours: faces keep theirs; the rounding/bevel takes its neighbours'.
    if (tris.length) buildFromTriangles(out, tris, 1, paintTriangles(tris, capturePaint(comp)));
    const check = analyzeMesh(out);
    if (out.faces.size === 0 || !isWatertight(check) || out.validate().length > 0 || check.volume <= 0) {
      throw new Error(`The result couldn't be rebuilt as a clean solid (details finer than ${TOL} mm?). Nothing was changed.`);
    }
    if (opts.kind === 'fillet') smoothRounding(out, geoms, corners, opts);
    keepSoft(out, softSegs);
    volumeChange += check.volume - before;
    results.push(out);
    oldFaces.push(...comp);
  }

  for (const f of oldFaces) mesh.removeFace(f);
  for (const r of results) copyGeometry(r, r.faces.values(), [], (p) => p, mesh);
  // Edges that bounded the old faces and now bound nothing go; loose lines the user drew stay.
  const ends = new Set<Vertex>();
  for (const e of [...mesh.edges.values()]) {
    if (e.faces.size > 0 || !hadFaces.has(e.id)) continue;
    ends.add(e.v0);
    ends.add(e.v1);
    mesh.removeEdge(e);
  }
  for (const v of ends) if (mesh.vertices.has(v.id)) mesh.healVertex(v);
  return { edges: edges.length, volumeChange };
}

/** Makes the rounded surfaces soft and smooth so they shade round: edges along each fillet and inside each ball corner. */
function smoothRounding(mesh: Mesh, geoms: readonly EdgeGeom[], corners: readonly Corner[], opts: EdgeTreatmentOptions): void {
  const r = opts.size;
  const tol = Math.max(1e-4, r * 1e-4);
  const n = Math.max(1, opts.segments);
  const axes = geoms.map((g) => {
    const c = g.a.pos.addScaled(g.u1, g.k * r).addScaled(g.m1, r);
    return { c, d: g.d, maxTurn: (Math.PI - g.alpha) / n };
  });
  const onAxis = (p: Vec3, ax: { c: Vec3; d: Vec3 }) => {
    const rel = p.sub(ax.c);
    return Math.abs(rel.sub(ax.d.scale(rel.dot(ax.d))).length() - r) < tol;
  };
  for (const e of mesh.edges.values()) {
    if (e.faces.size !== 2) continue;
    const [f, g] = [...e.faces] as [Face, Face];
    const turn = Math.acos(Math.max(-1, Math.min(1, f.normal.dot(g.normal))));
    const dir = e.direction;
    let smooth = axes.some((ax) => turn < ax.maxTurn + 0.02 && Math.abs(dir.dot(ax.d)) > 1 - 1e-6 && onAxis(e.v0.pos, ax) && onAxis(e.v1.pos, ax));
    if (!smooth) {
      smooth = corners.some(
        (c) => turn < Math.PI / 2 / n + 0.2 && Math.abs(e.v0.pos.distanceTo(c.center) - c.radius) < tol && Math.abs(e.v1.pos.distanceTo(c.center) - c.radius) < tol,
      );
    }
    if (smooth) {
      e.soft = true;
      e.smooth = true;
    }
  }
}

/** Edges lying along an edge that was soft/smooth before stay soft/smooth (a cylinder's sides, shortened by a rim fillet). */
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

// ---- Model level ----------------------------------------------------------------------

/** Where the edges are: the mesh being edited, or the definition of a selected group/component. */
export interface EdgeTarget {
  definitionId: number | null;
  edgeIds: number[];
}

export function targetMesh(model: Model, target: EdgeTarget): Mesh {
  if (target.definitionId === null) return model.active;
  const def = model.definitions.get(target.definitionId);
  if (!def) throw new Error('That group is gone.');
  return def.mesh;
}

/** Runs treatEdges on the targets (inside model.transact with scope 'all' when a definition is involved). */
export function treatTargets(api: ManifoldToplevel, model: Model, targets: readonly EdgeTarget[], opts: EdgeTreatmentOptions): EdgeTreatmentResult {
  const total: EdgeTreatmentResult = { edges: 0, volumeChange: 0 };
  for (const t of targets) {
    const r = treatEdges(api, targetMesh(model, t), t.edgeIds, opts);
    total.edges += r.edges;
    total.volumeChange += r.volumeChange;
  }
  return total;
}
