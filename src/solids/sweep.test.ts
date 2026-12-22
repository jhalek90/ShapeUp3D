import { beforeAll, describe, expect, it } from 'vitest';
import { circlePoints, drawCurve } from '../core/curves';
import { chainFrom, pathFromEdges } from '../core/followme';
import { buildFromTriangles } from '../core/importMesh';
import { Vec3 } from '../core/math';
import { Mesh, type Edge, type Face } from '../core/Mesh';
import { Model } from '../core/Model';
import { makeGroup } from '../core/groups';
import { Transform } from '../core/affine';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { analyzeMesh, isWatertight } from '../core/solid';
import { parseSTL, writeBinarySTL, type Triangle } from '../core/stl';
import { triangulateFace } from '../core/triangulate';
import { loadManifold, type ManifoldToplevel } from './manifold';
import { followMe, type FollowMeMode, type FollowMePath } from './sweep';

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
/** Area of the n-gon inscribed in a circle of radius r. */
const polyArea = (r: number, n = 24) => 0.5 * n * r * r * Math.sin((2 * Math.PI) / n);

/** Draws a closed loop (which makes a face) and returns that face. */
function profile(mesh: Mesh, pts: Vec3[]): Face {
  const before = new Set(mesh.faces.keys());
  drawPolyline(mesh, pts, true);
  // The new face with exactly these corners (drawing on a face also rebuilds that face).
  const f = [...mesh.faces.values()].find((x) => !before.has(x.id) && x.outer.length >= pts.length && pts.every((p) => x.outer.some((q) => q.pos.distanceTo(p) < 1e-6)));
  if (!f) throw new Error('no profile face');
  return f;
}

/** Draws loose path edges and returns them. */
function path(mesh: Mesh, pts: Vec3[], closed = false): Edge[] {
  return drawPolyline(mesh, pts, closed).edges;
}

function circlePath(mesh: Mesh, center: Vec3, normal: Vec3, r: number, n = 24): Edge[] {
  return drawCurve(mesh, circlePoints(center, normal, r, n), true, { kind: 'circle', center, normal, radius: r }).edges;
}

const edgesPath = (edges: Edge[]): FollowMePath => ({ kind: 'edges', edgeIds: edges.map((e) => e.id) });

function run(mesh: Mesh, face: Face, p: FollowMePath, mode: FollowMeMode = 'auto') {
  return followMe(api, mesh, face.id, p, mode);
}

/** The mesh is valid, watertight and outward; returns its volume. */
function solidVolume(mesh: Mesh): number {
  expect(mesh.validate()).toEqual([]);
  const r = analyzeMesh(mesh);
  expect(isWatertight(r)).toBe(true);
  expect(r.volume).toBeGreaterThan(0);
  return r.volume;
}

function triangles(mesh: Mesh): Triangle[] {
  return [...mesh.faces.values()].flatMap((f) => triangulateFace(f));
}

/** A box on the ground made with push/pull. */
function box(mesh: Mesh, x0: number, y0: number, x1: number, y1: number, h: number): void {
  drawPolyline(mesh, [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)], true);
  const f = [...mesh.faces.values()].find((x) => x.outer.every((p) => p.pos.z === 0))!;
  pushPull(mesh, f, f.normal.z < 0 ? -h : h);
}

/** A 24-sided cylinder on the ground made with push/pull, turned 7.5° so a facet (not an edge) faces +x. */
function cylinder(mesh: Mesh, r: number, h: number): void {
  const start = v(Math.cos(Math.PI / 24), Math.sin(Math.PI / 24));
  drawCurve(mesh, circlePoints(v(0, 0), Vec3.Z, r, 24, start), true, { kind: 'circle', center: v(0, 0), normal: Vec3.Z, radius: r });
  const f = [...mesh.faces.values()][0]!;
  pushPull(mesh, f, f.normal.z < 0 ? -h : h);
}

describe('Follow Me sweeps', () => {
  it('sweeps a rectangle along a straight edge into a box', () => {
    const m = new Mesh();
    const f = profile(m, [v(0, 0, 0), v(0, 10, 0), v(0, 10, 20), v(0, 0, 20)]);
    const p = path(m, [v(0, 0, 0), v(30, 0, 0)]);
    const r = run(m, f, edgesPath(p));
    expect(r.action).toBe('added');
    expect(solidVolume(m)).toBeCloseTo(6000, 6);
    expect(m.faces.size).toBe(6);
  });

  it('mitres an L-shaped path (volume = area × centre-line length)', () => {
    const m = new Mesh();
    const f = profile(m, [v(0, -5, 0), v(0, 5, 0), v(0, 5, 10), v(0, -5, 10)]);
    const p = path(m, [v(0, 0, 0), v(30, 0, 0), v(30, 40, 0)]);
    run(m, f, edgesPath(p));
    expect(solidVolume(m)).toBeCloseTo(100 * 70, 6);
    // Two arms: 2 caps, 4 sides each, the flat top and bottom of both arms merged; no soft edges.
    expect(m.faces.size).toBe(8);
    expect([...m.edges.values()].some((e) => e.soft)).toBe(false);
  });

  it('sweeps a circle profile around a circle path into a smooth torus', () => {
    const m = new Mesh();
    const prof = drawCurve(m, circlePoints(v(30, 0, 0), Vec3.Y, 5, 24), true, { kind: 'circle', center: v(30, 0, 0), normal: Vec3.Y, radius: 5 });
    const f = [...m.faces.values()].find((x) => x.outer.length === 24)!;
    expect(prof.edges.length).toBe(24);
    const p = circlePath(m, v(0, 0), Vec3.Z, 30);
    run(m, f, edgesPath(p));
    // Pappus on the polygons: the section square to each straight piece (the profile lies in the
    // mitre plane, 7.5° off square) × the 24-gon its centre travels.
    const expected = polyArea(5) * Math.cos(Math.PI / 24) * 24 * 2 * 30 * Math.sin(Math.PI / 24);
    const faceEdges = new Set([...m.faces.values()].flatMap((x) => m.faceEdges(x)));
    for (const e of faceEdges) expect(e.soft && e.smooth).toBe(true);
    expect(solidVolume(m)).toBeCloseTo(expected, 4);
    expect(Math.abs(expected - Math.PI * 25 * 2 * Math.PI * 30) / expected).toBeLessThan(0.03);
    // The path stays as loose edges.
    expect(p.every((e) => m.edges.has(e.id) && e.faces.size === 0)).toBe(true);
  });

  it('revolves a rectangle into a washer, around a circle path or an axis', () => {
    for (const how of ['circle', 'axis'] as const) {
      const m = new Mesh();
      const f = profile(m, [v(10, 0, 0), v(20, 0, 0), v(20, 0, 5), v(10, 0, 5)]);
      const p: FollowMePath = how === 'axis' ? { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI * 2, segments: 24 } : edgesPath(circlePath(m, v(0, 0), Vec3.Z, 20));
      run(m, f, p);
      expect(solidVolume(m)).toBeCloseTo(5 * (polyArea(20) - polyArea(10)), 4);
    }
  });

  it('revolves a rectangle touching the axis into a cylinder and a triangle into a cone', () => {
    const m = new Mesh();
    const f = profile(m, [v(0, 0, 0), v(10, 0, 0), v(10, 0, 20), v(0, 0, 20)]);
    run(m, f, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI * 2, segments: 24 });
    expect(solidVolume(m)).toBeCloseTo(20 * polyArea(10), 4);
    expect(m.faces.size).toBe(26);

    const c = new Mesh();
    const t = profile(c, [v(0, 0, 0), v(10, 0, 0), v(0, 0, 20)]);
    run(c, t, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI * 2, segments: 24 });
    expect(solidVolume(c)).toBeCloseTo((20 * polyArea(10)) / 3, 4);
  });

  it('revolves part of the way with typed angle and segments', () => {
    const m = new Mesh();
    const f = profile(m, [v(10, 0, 0), v(20, 0, 0), v(20, 0, 5), v(10, 0, 5)]);
    run(m, f, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI / 2, segments: 6 });
    const wedge = 6 * 0.5 * (400 - 100) * Math.sin(Math.PI / 12);
    expect(solidVolume(m)).toBeCloseTo(5 * wedge, 4);
    // Caps: the profile at the start, a copy turned 90° at the end.
    expect([...m.faces.values()].filter((x) => Math.abs(x.normal.z) < 1e-9 && (Math.abs(x.normal.x) > 0.999 || Math.abs(x.normal.y) > 0.999)).length).toBe(2);
  });

  it('refuses a profile crossing the axis or too big for a bend', () => {
    const m = new Mesh();
    const f = profile(m, [v(-3, 0, 0), v(7, 0, 0), v(7, 0, 5), v(-3, 0, 5)]);
    expect(() => run(m, f, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI * 2, segments: 24 })).toThrow(/crosses the axis/);

    const n = new Mesh();
    const g = profile(n, [v(0, -20, 0), v(0, 20, 0), v(0, 20, 10), v(0, -20, 10)]);
    // A hairpin: the 40 mm profile can't turn around 5 mm.
    const p = path(n, [v(0, 0, 0), v(30, 0, 0), v(30, 5, 0), v(0, 5, 0)]);
    const before = JSON.stringify(n.toJSON());
    expect(() => run(n, g, edgesPath(p))).toThrow(/too big for a bend/);
    expect(JSON.stringify(n.toJSON())).toBe(before);
  });

  it('keeps holes in the profile (a tube)', () => {
    const m = new Mesh();
    const outer = profile(m, [v(0, -10, 0), v(0, 10, 0), v(0, 10, 20), v(0, -10, 20)]);
    drawPolyline(m, [v(0, -5, 5), v(0, 5, 5), v(0, 5, 15), v(0, -5, 15)], true);
    const ring = m.faces.get(outer.id) ?? [...m.faces.values()].find((x) => x.holes.length === 1)!;
    const inner = [...m.faces.values()].find((x) => x !== ring)!;
    expect(ring.holes.length).toBe(1);
    const p = path(m, [v(0, 0, 0), v(30, 0, 0), v(30, 30, 0)]);
    run(m, ring, edgesPath(p));
    // The inner face is left where it was; the tube is the sweep.
    const tube = new Mesh();
    buildFromTriangles(tube, [...m.faces.values()].filter((x) => x.id !== inner.id).flatMap((x) => triangulateFace(x)));
    expect(solidVolume(tube)).toBeCloseTo((400 - 100) * 60, 4);
  });
});

describe('Follow Me merging with solids', () => {
  it('a profile on the top of a block, swept outward, merges into it', () => {
    const m = new Mesh();
    box(m, 0, 0, 20, 20, 10);
    const f = profile(m, [v(5, 5, 10), v(9, 5, 10), v(9, 9, 10), v(5, 9, 10)]);
    const p = path(m, [v(5, 5, 10), v(5, 5, 25), v(15, 5, 25)]);
    const r = run(m, f, edgesPath(p));
    expect(r.action).toBe('merged');
    expect(solidVolume(m)).toBeCloseTo(4000 + r.sweepVolume, 3);
    expect(r.sweepVolume).toBeGreaterThan(16 * 15);
  });

  it('a profile on a face, swept inward, cuts a pocket', () => {
    const m = new Mesh();
    box(m, 0, 0, 20, 20, 10);
    const f = profile(m, [v(5, 5, 10), v(9, 5, 10), v(9, 9, 10), v(5, 9, 10)]);
    const p = path(m, [v(5, 5, 10), v(5, 5, 4)]);
    const r = run(m, f, edgesPath(p));
    expect(r.action).toBe('cut');
    expect(solidVolume(m)).toBeCloseTo(4000 - 16 * 6, 3);
    // The path line stays (it now runs down the pocket's corner).
    expect(m.validate()).toEqual([]);
  });

  it('cuts a groove into a cylinder with a revolved profile, or adds a ring with Add', () => {
    for (const mode of ['auto', 'add'] as const) {
      const m = new Mesh();
      cylinder(m, 20, 30);
      const f = profile(m, [v(17, 0, 10), v(21, 0, 10), v(21, 0, 14), v(17, 0, 14)]);
      const r = run(m, f, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: Math.PI * 2, segments: 24 }, mode);
      const vol = solidVolume(m);
      if (mode === 'auto') {
        expect(r.action).toBe('cut');
        expect(vol).toBeCloseTo(30 * polyArea(20) - 4 * (polyArea(20) - polyArea(17)), 2);
      } else {
        expect(r.action).toBe('merged');
        expect(vol).toBeCloseTo(30 * polyArea(20) + 4 * (polyArea(21) - polyArea(20)), 2);
      }
      // The cylinder's sides are still smooth.
      expect([...m.edges.values()].filter((e) => e.smooth).length).toBeGreaterThan(24);
    }
  });

  it('chamfers the top of a box: a triangle on its side swept around the top face', () => {
    const m = new Mesh();
    box(m, 0, 0, 40, 30, 20);
    const f = profile(m, [v(0, 0, 20), v(0, 0, 17), v(3, 0, 20)]);
    const top = [...m.faces.values()].find((x) => x.normal.z > 0.99 && x.outer.every((p) => p.pos.z === 20))!;
    const r = run(m, f, { kind: 'face', faceId: top.id });
    expect(r.action).toBe('cut');
    // Mitred frame of a right-triangle section (legs 3) on a rectangle: volume = area × length of the
    // section's centroid path = 4.5 × (perimeter − 8 × 1) (centroid 1 mm in from each side).
    expect(solidVolume(m)).toBeCloseTo(24000 - 4.5 * (140 - 8), 2);
  });

  it('a free sweep away from a solid stays separate and leaves the solid alone', () => {
    const m = new Mesh();
    box(m, 0, 0, 10, 10, 10);
    const boxFaces = new Set(m.faces.keys());
    const f = profile(m, [v(50, 0, 0), v(50, 10, 0), v(50, 10, 10), v(50, 0, 10)]);
    const p = path(m, [v(50, 0, 0), v(70, 0, 0)]);
    expect(run(m, f, edgesPath(p)).action).toBe('added');
    expect([...boxFaces].every((id) => m.faces.has(id))).toBe(true);
    expect(solidVolume(m)).toBeCloseTo(1000 + 2000, 4);
  });

  it('is one undo step in a model transaction', () => {
    const model = new Model();
    model.transact('Draw', (m) => {
      drawPolyline(m, [v(0, 0, 0), v(0, 10, 0), v(0, 10, 10), v(0, 0, 10)], true);
      drawPolyline(m, [v(0, 0, 0), v(20, 0, 0)], false);
    });
    const before = JSON.stringify(model.toJSON());
    const faceId = [...model.active.faces.keys()][0]!;
    const pathIds = [...model.active.edges.values()].filter((e) => e.faces.size === 0).map((e) => e.id);
    model.transact('Follow Me', (m) => followMe(api, m, faceId, { kind: 'edges', edgeIds: pathIds }));
    expect(solidVolume(model.active)).toBeCloseTo(2000, 6);
    model.undo();
    expect(JSON.stringify(model.toJSON())).toBe(before);
  });
});

describe('Follow Me in an open group', () => {
  it('sweeps inside the group being edited, leaving the outside alone', () => {
    const model = new Model();
    model.transact('Box', (m) => box(m, 0, 0, 20, 20, 10));
    const inst = model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], [], 'group'))!;
    model.transact('Move', () => {
      inst.transform = Transform.translation(v(100, 0, 0)).multiply(inst.transform);
    });
    model.enter(inst.id);
    // In the open group, geometry is in world coordinates: the box now spans x 100..120.
    model.transact('Profile', (m) => drawPolyline(m, [v(105, 5, 10), v(109, 5, 10), v(109, 9, 10), v(105, 9, 10)], true));
    const face = [...model.active.faces.values()].find((f) => f.outer.length === 4 && f.outer.every((x) => x.pos.z === 10) && f.outer.some((x) => x.pos.x === 109))!;
    model.transact('Path', (m) => drawPolyline(m, [v(105, 5, 10), v(105, 5, 20)], false));
    const pathIds = [...model.active.edges.values()].filter((e) => e.faces.size === 0).map((e) => e.id);
    const r = model.transact('Follow Me', (m) => followMe(api, m, face.id, { kind: 'edges', edgeIds: pathIds }));
    expect(r.action).toBe('merged');
    expect(solidVolume(model.active)).toBeCloseTo(4000 + 160, 3);
    model.exit();
    expect(model.mesh.faces.size).toBe(0);
    expect(model.mesh.instances.size).toBe(1);
  });
});

describe('Follow Me path picking', () => {
  it('chains loose edges and whole curves from one clicked edge', () => {
    const m = new Mesh();
    const f = profile(m, [v(0, -2, 0), v(0, 2, 0), v(0, 2, 4), v(0, -2, 4)]);
    const line = path(m, [v(0, 0, 0), v(10, 0, 0), v(10, 10, 0)]);
    const chain = chainFrom(m, line[1]!, new Set(m.faceEdges(f)));
    expect(new Set(chain)).toEqual(new Set(line));
    const p = pathFromEdges(m, chain);
    expect(typeof p).toBe('object');
    if (typeof p === 'object') expect(p.points.length).toBe(3);

    const c = circlePath(m, v(50, 0), Vec3.Z, 10);
    expect(chainFrom(m, c[3]!).length).toBe(24);
  });

  it('refuses a branching path', () => {
    const m = new Mesh();
    const a = path(m, [v(0, 0), v(10, 0)]);
    const b = path(m, [v(10, 0), v(20, 0, 5)]);
    const c = path(m, [v(10, 0), v(10, 0, 9)]);
    expect(pathFromEdges(m, [...a, ...b, ...c])).toMatch(/branches/);
  });
});

describe('Follow Me printability', () => {
  it('exports a swept ring to STL that reimports watertight with the same volume', () => {
    const m = new Mesh();
    const f = profile(m, [v(10, 0, 0), v(14, 0, 0), v(14, 0, 3), v(10, 0, 3)]);
    run(m, f, edgesPath(circlePath(m, v(0, 0), Vec3.Z, 14)));
    const tris = triangles(m);
    const back = parseSTL(writeBinarySTL(tris));
    const re = new Mesh();
    buildFromTriangles(re, back);
    expect(solidVolume(re)).toBeCloseTo(3 * (polyArea(14) - polyArea(10)), 2);
  });
});

/** An n-sided polygon (ellipse-shaped) in the XZ plane. */
function polygon(cx: number, cz: number, rx: number, rz: number, n: number): Vec3[] {
  return Array.from({ length: n }, (_, k) => v(cx + rx * Math.cos((k / n) * Math.PI * 2), 0, cz + rz * Math.sin((k / n) * Math.PI * 2)));
}

/** Small seeded generator, so failures reproduce. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('Follow Me randomized', () => {
  // Split so no single test is seconds of solid work, which goes over the test timeout when
  // the machine is busy. The parts share one random sequence and the counts checked last.
  describe('random sweeps and revolves are valid, watertight, outward solids (or refused cleanly)', () => {
    const rand = rng(1485);
    let ok = 0;
    let refused = 0;
    const N = 300;
    const tryOne = () => {
      const m = new Mesh();
      const kind = rand();
      // A profile in the XZ plane (y = 0): a rectangle, triangle or small polygon, to the +x side.
      const x0 = 2 + rand() * 10;
      const w = 1 + rand() * 6;
      const z0 = rand() * 10;
      const h = 1 + rand() * 6;
      const shape = Math.floor(rand() * 3);
      const pts =
        shape === 0 ? [v(x0, 0, z0), v(x0 + w, 0, z0), v(x0 + w, 0, z0 + h), v(x0, 0, z0 + h)]
        : shape === 1 ? [v(x0, 0, z0), v(x0 + w, 0, z0), v(x0 + w * rand(), 0, z0 + h)]
        : polygon(x0 + w / 2, z0 + h / 2, w / 2, h / 2, 5 + Math.floor(rand() * 4)); // prettier-ignore
      let f: Face;
      try {
        f = profile(m, pts);
      } catch {
        return;
      }
      let p: FollowMePath;
      if (kind < 0.35) {
        const deg = 15 + Math.floor(rand() * 346);
        p = { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: ((rand() < 0.5 ? 1 : -1) * deg * Math.PI) / 180, segments: 3 + Math.floor(rand() * 30) };
      } else if (kind < 0.55) {
        p = edgesPath(circlePath(m, v(0, 0), Vec3.Z, x0 + w * rand(), 6 + Math.floor(rand() * 30)));
      } else {
        // A random polyline starting at the profile, heading off across it (along ±y) and turning.
        const ptsPath = [v(x0, 0, z0)];
        let dir = v(0, rand() < 0.5 ? 1 : -1, 0);
        for (let k = 0, n = 1 + Math.floor(rand() * 4); k < n; k++) {
          const len = 5 + rand() * 25;
          ptsPath.push(ptsPath[ptsPath.length - 1]!.addScaled(dir, len));
          const turn = (rand() - 0.5) * Math.PI * 0.9;
          const axis = rand() < 0.5 ? Vec3.Z : v(1, 0, 0);
          const c = Math.cos(turn);
          const s = Math.sin(turn);
          dir = dir.scale(c).add(axis.cross(dir).scale(s)).add(axis.scale(axis.dot(dir) * (1 - c))).normalize();
        }
        try {
          p = edgesPath(path(m, ptsPath));
        } catch {
          return;
        }
      }
      const faceId = f.id;
      if (!m.faces.has(faceId)) return;
      const before = JSON.stringify(m.toJSON());
      try {
        followMe(api, m, faceId, p);
      } catch (err) {
        // Refusals are readable and leave the mesh as it was (here: no transaction to roll back,
        // so only check nothing was half-done when the error came from the checks up front).
        expect((err as Error).message.length).toBeGreaterThan(10);
        expect(JSON.stringify(m.toJSON())).toBe(before);
        refused++;
        return;
      }
      expect(m.validate()).toEqual([]);
      const r = analyzeMesh(m);
      expect(isWatertight(r)).toBe(true);
      expect(r.volume).toBeGreaterThan(0);
      ok++;
    };
    const PER_TEST = 50;
    for (let from = 0; from < N; from += PER_TEST) {
      it(`${from}-${from + PER_TEST - 1}`, () => {
        for (let i = 0; i < PER_TEST; i++) tryOne();
      });
    }
    it('most of them work, and few profiles are skipped', () => {
      expect(ok).toBeGreaterThan(N * 0.6);
      expect(ok + refused).toBeGreaterThan(N * 0.9);
    });
  });
});

describe('Follow Me randomized merges and cuts', () => {
  it('random bosses, pockets and grooves on solids stay clean solids with the right volume', () => {
    const rand = rng(85);
    for (let i = 0; i < 40; i++) {
      const m = new Mesh();
      const groove = i % 2 === 1;
      let before: number;
      let r;
      if (groove) {
        cylinder(m, 20, 30);
        before = analyzeMesh(m).volume;
        const x0 = 12 + rand() * 6;
        const z0 = 2 + rand() * 20;
        const w = 1 + rand() * 6;
        const h = 1 + rand() * 6;
        const f = profile(m, [v(x0, 0, z0), v(x0 + w, 0, z0), v(x0 + w, 0, z0 + h), v(x0, 0, z0 + h)]);
        const deg = 30 + Math.floor(rand() * 331);
        r = run(m, f, { kind: 'axis', point: v(0, 0), dir: Vec3.Z, angle: (deg * Math.PI) / 180, segments: 4 + Math.floor(rand() * 30) });
      } else {
        box(m, 0, 0, 30, 30, 20);
        before = analyzeMesh(m).volume;
        const x0 = 3 + rand() * 15;
        const y0 = 3 + rand() * 15;
        const s = 1 + rand() * 8;
        const f = profile(m, [v(x0, y0, 20), v(x0 + s, y0, 20), v(x0 + s, y0 + s, 20), v(x0, y0 + s, 20)]);
        const len = (rand() < 0.5 ? -1 : 1) * (1 + rand() * 15);
        r = run(m, f, edgesPath(path(m, [v(x0, y0, 20), v(x0, y0, 20 + len)])));
        expect(r.action).toBe(len > 0 ? 'merged' : 'cut');
        // A straight sweep is push/pull: exact volume change (a pocket deeper than the block goes through).
        const depth = len > 0 ? len : -Math.min(-len, 20);
        expect(solidVolume(m)).toBeCloseTo(before + s * s * depth, 2);
      }
      const after = solidVolume(m);
      if (r.action === 'cut') expect(after).toBeLessThan(before + 1e-6);
      else expect(after).toBeGreaterThan(before - 1e-6);
    }
  });
});
