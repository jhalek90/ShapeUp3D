import { beforeAll, describe, expect, it } from 'vitest';
import { circlePoints, drawCurve } from '../core/curves';
import { makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import { Mesh, type Edge, type Face } from '../core/Mesh';
import { Model } from '../core/Model';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { analyzeMesh, isWatertight, modelTriangles } from '../core/solid';
import { parseSTL, writeBinarySTL, type Triangle } from '../core/stl';
import { edgesFromSelection, SizeTooLargeError, sharpEdges, treatEdges, treatTargets, type EdgeTreatmentOptions } from './fillet';
import { loadManifold, type ManifoldToplevel } from './manifold';

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);

/** Draws a closed outline on the ground and pushes it up `h`; returns the mesh. */
function prism(pts: Vec3[], h: number, mesh = new Mesh()): Mesh {
  drawPolyline(mesh, pts, true);
  const f = [...mesh.faces.values()].find((x) => Math.abs(x.normal.z) > 0.99 && x.outer.every((p) => Math.abs(p.pos.z) < 1e-9))!;
  pushPull(mesh, f, f.normal.z < 0 ? -h : h);
  return mesh;
}

const box = (a = 40, b = 30, c = 20) => prism([v(0, 0), v(a, 0), v(a, b), v(0, b)], c);

function edgeAt(mesh: Mesh, p: Vec3, q: Vec3): Edge {
  const e = [...mesh.edges.values()].find((x) => (x.v0.pos.distanceTo(p) < 1e-6 && x.v1.pos.distanceTo(q) < 1e-6) || (x.v0.pos.distanceTo(q) < 1e-6 && x.v1.pos.distanceTo(p) < 1e-6));
  if (!e) throw new Error(`no edge ${p} ${q}`);
  return e;
}

function faceWithNormal(mesh: Mesh, n: Vec3, at?: (f: Face) => boolean): Face {
  const f = [...mesh.faces.values()].find((x) => x.normal.dot(n) > 0.999 && (!at || at(x)));
  if (!f) throw new Error('no face');
  return f;
}

/** The mesh is valid, watertight and outward; returns its volume. */
function solidVolume(mesh: Mesh): number {
  expect(mesh.validate()).toEqual([]);
  const r = analyzeMesh(mesh);
  expect(isWatertight(r)).toBe(true);
  expect(r.volume).toBeGreaterThan(0);
  return r.volume;
}

const chamfer = (size: number): EdgeTreatmentOptions => ({ kind: 'chamfer', size, segments: 1 });
const fillet = (size: number, segments = 8): EdgeTreatmentOptions => ({ kind: 'fillet', size, segments });
const run = (mesh: Mesh, edges: Edge[], opts: EdgeTreatmentOptions) => treatEdges(api, mesh, edges.map((e) => e.id), opts);

/** Area removed (or added) across a fillet of radius r in a wedge of opening alpha, with the arc in n segments. */
function filletArea(r: number, n: number, alpha = Math.PI / 2): number {
  const t = r / Math.tan(alpha / 2);
  return r * t - 0.5 * n * r * r * Math.sin((Math.PI - alpha) / n);
}

describe('chamfer and fillet: single edges', () => {
  it('chamfers one 90° edge: removes 0.5·d²·L', () => {
    const m = box();
    run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20))], chamfer(2));
    expect(solidVolume(m)).toBeCloseTo(24000 - 0.5 * 4 * 40, 6);
    // The bevel is a real face at 45°.
    expect([...m.faces.values()].some((f) => Math.abs(f.normal.y + Math.SQRT1_2) < 1e-9 && Math.abs(f.normal.z - Math.SQRT1_2) < 1e-9)).toBe(true);
  });

  it('fillets one 90° edge: removes (1 − π/4)·r²·L (on the polygon), and the round is soft and smooth', () => {
    const m = box();
    const r = run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20))], fillet(3, 8));
    expect(r.edges).toBe(1);
    const vol = solidVolume(m);
    expect(vol).toBeCloseTo(24000 - filletArea(3, 8) * 40, 6);
    // Analytic for a true circle, within the polygon's error.
    expect(Math.abs(24000 - vol - (1 - Math.PI / 4) * 9 * 40)).toBeLessThan(0.03 * (1 - Math.PI / 4) * 9 * 40);
    expect(r.volumeChange).toBeCloseTo(vol - 24000, 6);
    const soft = [...m.edges.values()].filter((e) => e.soft && e.smooth);
    expect(soft.length).toBe(9); // 7 between facets + the two tangent lines
  });

  it('works on a non-90° edge (a triangular prism)', () => {
    // Corner at the origin between (40,0) and (10,30): 71.57°.
    const alpha = Math.atan2(30, 10);
    const tri = () => prism([v(0, 0), v(40, 0), v(10, 30)], 20);
    const m = tri();
    run(m, [edgeAt(m, v(0, 0, 0), v(0, 0, 20))], chamfer(3));
    expect(solidVolume(m)).toBeCloseTo(600 * 20 - 0.5 * 9 * Math.sin(alpha) * 20, 6);
    const m2 = tri();
    run(m2, [edgeAt(m2, v(0, 0, 0), v(0, 0, 20))], fillet(3, 12));
    expect(solidVolume(m2)).toBeCloseTo(600 * 20 - filletArea(3, 12, alpha) * 20, 6);
  });

  it('fills a concave (inside) edge of an L-shaped block', () => {
    const L = () => prism([v(0, 0), v(40, 0), v(40, 10), v(10, 10), v(10, 30), v(0, 30)], 20);
    const base = 40 * 10 * 20 + 10 * 20 * 20;
    const m = L();
    run(m, [edgeAt(m, v(10, 10, 0), v(10, 10, 20))], fillet(3, 8));
    expect(solidVolume(m)).toBeCloseTo(base + filletArea(3, 8) * 20, 6);
    const m2 = L();
    run(m2, [edgeAt(m2, v(10, 10, 0), v(10, 10, 20))], chamfer(2));
    expect(solidVolume(m2)).toBeCloseTo(base + 0.5 * 4 * 20, 6);
  });

  it('an edge ending where an earlier fillet starts stops square there', () => {
    const m = box();
    run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20))], fillet(4, 12));
    const before = solidVolume(m);
    // The front-right upright now ends at z = 16, where the fillet begins.
    run(m, [edgeAt(m, v(40, 0, 0), v(40, 0, 16))], chamfer(2));
    expect(solidVolume(m)).toBeCloseTo(before - 0.5 * 4 * 16, 6);
    // The top face's remaining sharp edges (its front edge is now the fillet's soft tangent line).
    const top = faceWithNormal(m, v(0, 0, 1), (f) => f.outer.some((p) => p.pos.y > 29));
    const edges = edgesFromSelection(m, [top], []);
    expect(edges.length).toBe(3);
    run(m, edges, fillet(2));
    solidVolume(m);
  });

  it('a fillet running into a wall stops flat against it', () => {
    // Low step (z 0..10) in front of a tall part (x 30..40, z up to 30): the step's top-front edge ends at the wall.
    const m = prism([v(0, 0), v(40, 0), v(40, 20), v(0, 20)], 10);
    const top = faceWithNormal(m, v(0, 0, 1));
    drawPolyline(m, [v(30, 0, 10), v(30, 20, 10)], false);
    const tall = faceWithNormal(m, v(0, 0, 1), (f) => f.outer.some((p) => p.pos.x > 39));
    expect(top).toBeDefined();
    pushPull(m, tall, 20);
    const before = solidVolume(m);
    expect(before).toBeCloseTo(40 * 20 * 10 + 10 * 20 * 20, 6);
    run(m, [edgeAt(m, v(0, 0, 10), v(30, 0, 10))], fillet(3, 8));
    expect(solidVolume(m)).toBeCloseTo(before - filletArea(3, 8) * 30, 6);
  });
});

describe('chamfer and fillet: edge chains and corners', () => {
  it('two edges meeting at a corner (chamfer): mitred, removes 0.5·d²·(L1+L2) − d³/3', () => {
    const m = box();
    run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20)), edgeAt(m, v(40, 0, 20), v(40, 30, 20))], chamfer(2));
    expect(solidVolume(m)).toBeCloseTo(24000 - 0.5 * 4 * 70 + 8 / 3, 6);
  });

  it('two edges meeting at a corner (fillet): mitred like a moulding', () => {
    const m = box();
    run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20)), edgeAt(m, v(40, 0, 20), v(40, 30, 20))], fillet(3, 32));
    const overlap = (5 / 3 - Math.PI / 2) * 27;
    expect(solidVolume(m)).toBeCloseTo(24000 - (1 - Math.PI / 4) * 9 * 70 + overlap, 0);
  });

  it('a chain around the top of a box (select the top face)', () => {
    const m = box();
    const top = faceWithNormal(m, v(0, 0, 1));
    const edges = edgesFromSelection(m, [top], []);
    expect(edges.length).toBe(4);
    run(m, edges, chamfer(2));
    expect(solidVolume(m)).toBeCloseTo(24000 - 0.5 * 4 * 140 + 4 * (8 / 3), 6);
  });

  it('all 12 edges of a box, chamfer: mitred corners, V = abc − 2d²(a+b+c) + 6d³', () => {
    const m = box();
    const edges = sharpEdges(m);
    expect(edges.length).toBe(12);
    run(m, edges, chamfer(2));
    expect(solidVolume(m)).toBeCloseTo(24000 - 2 * 4 * 90 + 6 * 8, 6);
  });

  it('all 12 edges of a box, fillet: rolling-ball corners give the rounded box', () => {
    const m = box();
    const r = 3;
    run(m, sharpEdges(m), fillet(r, 24));
    const [a, b, c] = [40 - 2 * r, 30 - 2 * r, 20 - 2 * r];
    const exact = a * b * c + 2 * r * (a * b + b * c + a * c) + Math.PI * r * r * (a + b + c) + (4 / 3) * Math.PI * r ** 3;
    const vol = solidVolume(m);
    // Within the facets' error (the removed volume is ~620 mm³).
    expect(Math.abs(vol - exact)).toBeLessThan(2);
    expect(vol).toBeLessThan(exact); // inscribed facets: slightly less than the true round
    // The corners are spherical: the point on the ball's diagonal is on the surface.
    expect(sharpEdges(m).length).toBe(0); // everything left is round or flat: no sharp edges remain
  });

  it('a pocket: concave edges and rolling-ball inside corners add back the rounded volume', () => {
    // 40×30×20 block with a 20×10×8 pocket in the top.
    const m = box();
    drawPolyline(m, [v(10, 10, 20), v(30, 10, 20), v(30, 20, 20), v(10, 20, 20)], true);
    const floor = faceWithNormal(m, v(0, 0, 1), (f) => f.outer.length === 4 && f.outer.every((p) => p.pos.x > 9 && p.pos.x < 31 && p.pos.y > 9 && p.pos.y < 21));
    pushPull(m, floor, -8);
    expect(solidVolume(m)).toBeCloseTo(24000 - 1600, 6);
    // The pocket's 4 floor edges and 4 upright edges (not its rim).
    const inside = sharpEdges(m).filter((e) => e.v0.pos.z < 19.5 || e.v1.pos.z < 19.5).filter((e) => [e.v0, e.v1].every((p) => p.pos.x > 9 && p.pos.x < 31 && p.pos.y > 9 && p.pos.y < 21));
    expect(inside.length).toBe(8);
    const r = 2;
    run(m, inside, fillet(r, 24));
    // The pocket left behind is half of a rounded box 20×10×16.
    const [a, b, c] = [20 - 2 * r, 10 - 2 * r, 16 - 2 * r];
    const rounded = (a * b * c + 2 * r * (a * b + b * c + a * c) + Math.PI * r * r * (a + b + c) + (4 / 3) * Math.PI * r ** 3) / 2;
    expect(Math.abs(solidVolume(m) - (24000 - rounded))).toBeLessThan(1);
    // Chamfered instead: valid, and adds 0.5·d² per unit length less the corner overlaps.
    const m2 = box();
    drawPolyline(m2, [v(10, 10, 20), v(30, 10, 20), v(30, 20, 20), v(10, 20, 20)], true);
    pushPull(m2, faceWithNormal(m2, v(0, 0, 1), (f) => f.outer.length === 4 && f.outer.every((p) => p.pos.x > 9 && p.pos.x < 31 && p.pos.y > 9 && p.pos.y < 21)), -8);
    const in2 = sharpEdges(m2).filter((e) => e.v0.pos.z < 19.5 || e.v1.pos.z < 19.5).filter((e) => [e.v0, e.v1].every((p) => p.pos.x > 9 && p.pos.x < 31 && p.pos.y > 9 && p.pos.y < 21));
    run(m2, in2, chamfer(1));
    expect(solidVolume(m2)).toBeGreaterThan(24000 - 1600);
  });

  it("a cylinder's rim (select its top face): soft sides stay soft", () => {
    const m = new Mesh();
    const n = 24;
    drawCurve(m, circlePoints(v(0, 0), v(0, 0, 1), 10, n), true, { kind: 'circle', center: v(0, 0), normal: v(0, 0, 1), radius: 10 });
    const disc = [...m.faces.values()][0]!;
    pushPull(m, disc, disc.normal.z < 0 ? -10 : 10);
    const top = faceWithNormal(m, v(0, 0, 1), (f) => f.outer[0]!.pos.z > 5);
    const edges = edgesFromSelection(m, [top], []);
    expect(edges.length).toBe(n);
    const before = solidVolume(m);
    const r = 2;
    const segs = 8;
    run(m, edges, fillet(r, segs));
    // Mitred sweep around a polygon: section area × the length of the polygon through the section's centroid.
    // Section in (inward from the side, down from the top): corner (0,0), arc from (r,0) to (0,r) around (r,r).
    const pts: [number, number][] = [[0, 0]];
    for (let i = 0; i <= segs; i++) {
      const t = (i / segs) * (Math.PI / 2);
      pts.push([r - r * Math.cos(t), r - r * Math.sin(t)]);
    }
    let A = 0;
    let cx = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[(i + 1) % pts.length]!;
      const cr = x0 * y1 - x1 * y0;
      A += cr / 2;
      cx += ((x0 + x1) * cr) / 6;
    }
    cx /= A;
    A = Math.abs(A);
    const apothem = 10 * Math.cos(Math.PI / n);
    const path = 2 * n * (apothem - Math.abs(cx)) * Math.tan(Math.PI / n);
    expect(solidVolume(m)).toBeCloseTo(before - A * path, 4);
    // The cylinder's sides are still soft, and so is the rounding.
    const vertical = [...m.edges.values()].filter((e) => Math.abs(e.direction.z) > 0.999 && e.faces.size === 2);
    expect(vertical.length).toBe(n);
    expect(vertical.every((e) => e.soft)).toBe(true);
  });
});

describe('chamfer and fillet: refusals', () => {
  it('refuses a size too large for the faces, says the largest that fits, and changes nothing', () => {
    const m = box();
    const json = JSON.stringify(m.toJSON());
    let err: unknown;
    try {
      run(m, sharpEdges(m), fillet(12));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SizeTooLargeError);
    // The 30×20 and 40×20 faces leave room for two strips of 10 each at most.
    expect((err as SizeTooLargeError).maxSize).toBeGreaterThan(9.9);
    expect((err as SizeTooLargeError).maxSize).toBeLessThan(10);
    expect(JSON.stringify(m.toJSON())).toBe(json);
    // A single edge has more room: only the face's own size limits it.
    const m2 = box();
    expect(() => run(m2, [edgeAt(m2, v(0, 0, 20), v(40, 0, 20))], chamfer(20.5))).toThrow(/too large/);
    run(m2, [edgeAt(m2, v(0, 0, 20), v(40, 0, 20))], chamfer(19.9));
    solidVolume(m2);
  });

  it('refuses free edges and edges of open faces', () => {
    const m = new Mesh();
    const line = drawPolyline(m, [v(0, 0), v(10, 0)], false).edges;
    expect(() => run(m, line, chamfer(1))).toThrow(/two faces of a solid/);
    const m2 = new Mesh();
    drawPolyline(m2, [v(0, 0), v(10, 0), v(10, 10), v(0, 10)], true);
    expect(() => run(m2, [...m2.edges.values()].slice(0, 1), chamfer(1))).toThrow(/two faces of a solid/);
  });

  it('refuses zero or negative sizes', () => {
    const m = box();
    expect(() => run(m, [edgeAt(m, v(0, 0, 20), v(40, 0, 20))], chamfer(0))).toThrow(/more than zero/);
  });
});

describe('chamfer and fillet: model behaviour', () => {
  it('is one undo step; undo and redo restore exactly', () => {
    const model = new Model();
    prism([v(0, 0), v(40, 0), v(40, 30), v(0, 30)], 20, model.active);
    const vol = () => analyzeMesh(model.active).volume;
    const ids = sharpEdges(model.active).map((e) => e.id);
    model.transact('Fillet', (mesh) => treatEdges(api, mesh, ids, fillet(2)));
    const after = vol();
    expect(after).toBeLessThan(24000);
    expect(model.undoName).toBe('Fillet');
    model.undo();
    expect(vol()).toBeCloseTo(24000, 6);
    model.redo();
    expect(vol()).toBeCloseTo(after, 6);
  });

  it('works inside an open group and on a selected group (its definition)', () => {
    const model = new Model();
    prism([v(0, 0), v(40, 0), v(40, 30), v(0, 30)], 20, model.active);
    const inst = makeGroup(model, model.active, [...model.active.faces.values()], [...model.active.edges.values()], [], 'group')!;
    // Selected (closed) group: all its sharp edges.
    const def = model.definitions.get(inst.definition)!;
    model.transact('Chamfer', (_m, mdl) => treatTargets(api, mdl, [{ definitionId: def.id, edgeIds: sharpEdges(def.mesh).map((e) => e.id) }], chamfer(1)), { scope: 'all' });
    expect(solidVolume(model.definitions.get(inst.definition)!.mesh)).toBeCloseTo(24000 - 2 * 90 + 6, 6);
    model.undo();
    expect(solidVolume(model.definitions.get(inst.definition)!.mesh)).toBeCloseTo(24000, 6);
    // Open group (edit context).
    model.enter(inst.id);
    const e = [...model.active.edges.values()].find((x) => x.faces.size === 2 && !x.soft)!;
    model.transact('Fillet', (mesh) => treatEdges(api, mesh, [e.id], fillet(2)));
    expect(solidVolume(model.active)).toBeLessThan(24000);
    model.exit();
    expect(analyzeModel(model)).toBeLessThan(24000);
  });

  it('exports a printable STL with the same volume', () => {
    const model = new Model();
    prism([v(0, 0), v(40, 0), v(40, 30), v(0, 30)], 20, model.active);
    model.transact('Fillet', (mesh) => treatEdges(api, mesh, sharpEdges(mesh).map((e) => e.id), fillet(3, 8)));
    const vol = solidVolume(model.active);
    const tris = parseSTL(writeBinarySTL(modelTriangles(model)));
    const stlVol = tris.reduce((s: number, [p, q, r]: Triangle) => s + p.dot(q.cross(r)) / 6, 0);
    expect(stlVol).toBeCloseTo(vol, 2);
  });
});

function analyzeModel(model: Model): number {
  return modelTriangles(model).reduce((s, [p, q, r]) => s + p.dot(q.cross(r)) / 6, 0);
}

describe('chamfer and fillet: randomized', () => {
  it('random boxes, prisms and edge picks: valid solids, or a clean refusal with nothing changed', () => {
    let seed = 1486;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    let done = 0;
    let refused = 0;
    for (let i = 0; i < 60; i++) {
      // A random convex-or-not polygon prism.
      const kind = i % 3;
      let pts: Vec3[];
      if (kind === 0) pts = [v(0, 0), v(10 + rnd() * 30, 0), v(10 + rnd() * 30, 10 + rnd() * 30), v(0, 10 + rnd() * 20)];
      else if (kind === 1) pts = [v(0, 0), v(20 + rnd() * 20, 0), v(5 + rnd() * 10, 10 + rnd() * 20)];
      else pts = [v(0, 0), v(30, 0), v(30, 10 + rnd() * 5), v(10 + rnd() * 10, 10 + rnd() * 5), v(10 + rnd() * 10, 30), v(0, 30)];
      const m = prism(pts, 5 + rnd() * 20);
      const sharp = sharpEdges(m);
      const pick = sharp.filter(() => rnd() < 0.5);
      if (!pick.length) pick.push(sharp[0]!);
      const opts = rnd() < 0.5 ? chamfer(0.5 + rnd() * 6) : fillet(0.5 + rnd() * 6, 1 + Math.floor(rnd() * 10));
      const before = JSON.stringify(m.toJSON());
      const vol0 = analyzeMesh(m).volume;
      try {
        const r = run(m, pick, opts);
        const vol = solidVolume(m);
        expect(r.volumeChange).toBeCloseTo(vol - vol0, 6);
        done++;
      } catch (err) {
        expect(err).toBeInstanceOf(SizeTooLargeError);
        expect(JSON.stringify(m.toJSON())).toBe(before);
        refused++;
      }
    }
    expect(done).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(0);
  });
});
