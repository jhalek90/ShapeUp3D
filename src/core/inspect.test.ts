import { describe, expect, it } from 'vitest';
import { Transform } from './affine';
import { circlePoints, drawCurve } from './curves';
import {
  deleteInternalFaces,
  deleteLooseEdges,
  deleteStrayFaces,
  estimateMinWall,
  fillPlanarHoles,
  fixAll,
  inspectMesh,
  weldNearVertices,
} from './inspect';
import { Vec3 } from './math';
import { Mesh } from './Mesh';
import { drawPolyline, eraseFaces } from './ops';
import { pushPull } from './pushpull';
import { analyzeMesh, isWatertight, orientFaces } from './solid';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** A w × d × h box drawn like a user would: rectangle, then push/pull. */
function drawnBox(m: Mesh, w = 10, d = 10, h = 10): void {
  drawPolyline(m, rect(0, 0, w, d), true);
  pushPull(m, [...m.faces.values()][0]!, -h);
}

type Side = 'x0' | 'x1' | 'y0' | 'y1' | 'z0' | 'z1';

/** An axis-aligned cube made directly from faces (no splitting/merging), outward-facing. */
function cube(m: Mesh, o: Vec3, s: number, skip: Side[] = [], offsetTop = v(0, 0, 0)): void {
  const P = (x: number, y: number, z: number) => m.addVertex(o.add(v(x * s, y * s, z * s)).add(z === 1 ? offsetTop : v(0, 0, 0)));
  const sides: [Side, Vec3, ReturnType<typeof P>[]][] = [
    ['z0', v(0, 0, -1), [P(0, 0, 0), P(1, 0, 0), P(1, 1, 0), P(0, 1, 0)]],
    ['z1', v(0, 0, 1), [P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)]],
    ['x0', v(-1, 0, 0), [P(0, 0, 0), P(0, 1, 0), P(0, 1, 1), P(0, 0, 1)]],
    ['x1', v(1, 0, 0), [P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)]],
    ['y0', v(0, -1, 0), [P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)]],
    ['y1', v(0, 1, 0), [P(0, 1, 0), P(1, 1, 0), P(1, 1, 1), P(0, 1, 1)]],
  ];
  for (const [name, n, loop] of sides) if (!skip.includes(name)) m.addFace(loop, [], n);
}

/** The checks every fix must pass: valid mesh, closed solid, expected volume. */
function expectSolid(m: Mesh, volume: number, digits = 6): void {
  expect(m.validate()).toEqual([]);
  const r = analyzeMesh(m);
  expect(isWatertight(r)).toBe(true);
  expect(r.volume).toBeCloseTo(volume, digits);
  expect(inspectMesh(m).solid).toBe(true);
}

/** Area of the 24-gon inscribed in a circle of radius r. */
const polyArea = (r: number) => 0.5 * 24 * r * r * Math.sin((2 * Math.PI) / 24);

describe('Solid Inspector: detection', () => {
  it('a clean box is a solid with nothing to report', () => {
    const m = new Mesh();
    drawnBox(m);
    const r = inspectMesh(m);
    expect(r.solid).toBe(true);
    expect(r.volume).toBeCloseTo(1000, 6);
    for (const k of ['openEdges', 'holes', 'tangledEdges', 'touchingEdges', 'reversedEdges', 'internalFaces', 'strayFaces', 'looseEdges', 'tinyFaces', 'nearVertices', 'selfIntersections'] as const) {
      expect(r[k]).toHaveLength(0);
    }
  });

  it('counts open edges and traces them into a flat hole', () => {
    const m = new Mesh();
    drawnBox(m);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z > 0.99));
    const r = inspectMesh(m);
    expect(r.solid).toBe(false);
    expect(r.openEdges).toHaveLength(4);
    expect(r.holes).toHaveLength(1);
    expect(r.holes[0]).toMatchObject({ closed: true, planar: true });
    expect(r.holes[0]!.loop).toHaveLength(4);
  });

  it('a reversed face next to a hole still counts as one flat hole', () => {
    const m = new Mesh();
    drawnBox(m);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z > 0.99));
    m.reverseFace([...m.faces.values()].find((f) => f.normal.x > 0.99)!);
    const r = inspectMesh(m);
    expect(r.holes).toHaveLength(1);
    expect(r.holes[0]).toMatchObject({ closed: true, planar: true });
    expect(r.reversedFaces).toBe(1);
  });

  it('finds self-intersecting faces (two boxes overlapping in one mesh, never intersected)', () => {
    const m = new Mesh();
    cube(m, v(0, 0, 0), 10);
    cube(m, v(5, 5, 5), 10);
    const r = inspectMesh(m);
    expect(r.selfIntersections.length).toBeGreaterThan(0);
    expect(r.openEdges).toHaveLength(0);
    expect(r.solid).toBe(false);
  });

  it('flags slivers thinner than the tolerance as tiny faces', () => {
    const m = new Mesh();
    drawnBox(m);
    const a = m.addVertex(v(0, 0, 30));
    const b = m.addVertex(v(10, 0, 30));
    const c = m.addVertex(v(5, 0.0005, 30));
    m.addFace([a, b, c]);
    expect(inspectMesh(m).tinyFaces).toHaveLength(1);
  });

  it('reports edges where two bodies touch (4 faces) separately from tangled ones', () => {
    const m = new Mesh();
    cube(m, v(0, 0, 0), 10);
    cube(m, v(10, 10, 0), 10); // touches the first along the vertical edge x=10, y=10
    const r = inspectMesh(m);
    expect(r.touchingEdges).toHaveLength(1);
    expect(r.tangledEdges).toHaveLength(0);
  });
});

describe('Solid Inspector: fixes (before/after)', () => {
  it('closes a flat hole with an outward-facing face', () => {
    const m = new Mesh();
    drawnBox(m);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z > 0.99));
    expect(isWatertight(analyzeMesh(m))).toBe(false);
    expect(fillPlanarHoles(m)).toEqual({ filled: 1, skipped: 0 });
    expectSolid(m, 1000);
    expect([...m.faces.values()].some((f) => f.normal.z > 0.99)).toBe(true);
  });

  it('closes a ring-shaped hole (outline plus the mouth of a through hole) as one face with a hole', () => {
    const m = new Mesh();
    drawnBox(m, 20, 20, 10);
    const top = [...m.faces.values()].find((f) => f.normal.z > 0.99)!;
    drawCurve(m, circlePoints(v(10, 10, 10), Vec3.Z, 5, 24), true, { kind: 'circle', center: v(10, 10, 10), normal: Vec3.Z, radius: 5 });
    const disk = [...m.faces.values()].find((f) => f.normal.z > 0.99 && f.holes.length === 0 && f !== top)!;
    pushPull(m, disk, -10); // through hole
    const expected = 4000 - polyArea(5) * 10;
    expectSolid(m, expected, 4);

    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z > 0.99));
    const before = inspectMesh(m);
    expect(before.holes).toHaveLength(2);
    expect(before.openEdges).toHaveLength(4 + 24);
    expect(fillPlanarHoles(m)).toEqual({ filled: 2, skipped: 0 });
    const top2 = [...m.faces.values()].filter((f) => f.normal.z > 0.99);
    expect(top2).toHaveLength(1);
    expect(top2[0]!.holes).toHaveLength(1);
    expectSolid(m, expected, 4);
  });

  it("leaves a hole that isn't flat and says so", () => {
    const m = new Mesh();
    drawnBox(m);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z > 0.99 || f.normal.y < -0.99));
    const r = inspectMesh(m);
    expect(r.holes).toHaveLength(1);
    expect(r.holes[0]!.planar).toBe(false);
    expect(fillPlanarHoles(m)).toEqual({ filled: 0, skipped: 1 });
    expect(m.validate()).toEqual([]);
  });

  it('turns a reversed face around', () => {
    const m = new Mesh();
    drawnBox(m);
    m.reverseFace([...m.faces.values()][2]!);
    const r = inspectMesh(m);
    expect(r.reversedFaces).toBe(1);
    expect(r.reversedEdges).toHaveLength(4);
    expect(orientFaces(m)).toBe(1);
    expectSolid(m, 1000);
  });

  it('deletes loose edges inside and outside the solid', () => {
    const m = new Mesh();
    drawnBox(m);
    drawPolyline(m, [v(2, 2, 2), v(8, 8, 8)], false); // inside
    drawPolyline(m, [v(20, 0, 0), v(30, 0, 0), v(30, 10, 0)], false); // outside, not closed
    const r = inspectMesh(m);
    expect(r.looseEdges).toHaveLength(3);
    expect(r.solid).toBe(false);
    expect(deleteLooseEdges(m)).toBe(3);
    expectSolid(m, 1000);
  });

  it('deletes a fin sticking out of the solid', () => {
    const m = new Mesh();
    drawnBox(m);
    drawPolyline(m, [v(0, 0, 10), v(10, 0, 10), v(10, 0, 20), v(0, 0, 20)], true);
    const r = inspectMesh(m);
    expect(r.strayFaces).toHaveLength(1);
    expect(r.tangledEdges).toHaveLength(1);
    expect(deleteStrayFaces(m)).toBe(1);
    expectSolid(m, 1000);
  });

  it('deletes a loose sheet floating inside the solid', () => {
    const m = new Mesh();
    drawnBox(m);
    const a = m.addVertex(v(2, 2, 5));
    const b = m.addVertex(v(8, 2, 5));
    const c = m.addVertex(v(5, 8, 5));
    m.addFace([a, b, c]);
    const r = inspectMesh(m);
    expect(r.strayFaces).toHaveLength(1);
    expect(r.internalFaces).toHaveLength(0);
    expect(deleteStrayFaces(m)).toBe(1);
    expectSolid(m, 1000);
  });

  it('never calls the body itself stray, even with a hole and a fin', () => {
    const m = new Mesh();
    drawnBox(m);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.z < -0.99));
    drawPolyline(m, [v(0, 0, 10), v(10, 0, 10), v(10, 0, 20), v(0, 0, 20)], true);
    expect(inspectMesh(m).strayFaces).toHaveLength(1);
    const fixed = fixAll(m);
    expect(fixed).toMatchObject({ strayFaces: 1, holesFilled: 1 });
    expectSolid(m, 1000);
  });

  it('deletes an internal wall between two halves', () => {
    const m = new Mesh();
    cube(m, v(0, 0, 0), 10);
    cube(m, v(10, 0, 0), 10, ['x0']); // shares the first cube's x=10 face
    const r = inspectMesh(m);
    expect(r.internalFaces).toHaveLength(1);
    expect(r.solid).toBe(false);
    expect(deleteInternalFaces(m)).toBe(1);
    expectSolid(m, 2000);
  });

  it('deletes both copies of a doubled internal wall', () => {
    const m = new Mesh();
    cube(m, v(0, 0, 0), 10);
    cube(m, v(10, 0, 0), 10);
    expect(inspectMesh(m).internalFaces).toHaveLength(2);
    expect(deleteInternalFaces(m)).toBe(2);
    expectSolid(m, 2000);
  });

  it('welds a top that was drawn a hair away from the walls', () => {
    const m = new Mesh();
    cube(m, v(0, 0, 0), 10, ['z1']);
    // The top, 0.004 mm off in x: beyond TOL (so not welded on creation), within the weld tolerance.
    const top = [v(0, 0, 10), v(10, 0, 10), v(10, 10, 10), v(0, 10, 10)].map((p) => m.addVertex(p.add(v(0.004, 0, 0))));
    m.addFace(top, [], Vec3.Z);
    const r = inspectMesh(m);
    expect(r.nearVertices).toHaveLength(4);
    expect(r.openEdges).toHaveLength(8);
    expect(weldNearVertices(m, 0.01)).toBe(4);
    expect(m.validate()).toEqual([]);
    const after = analyzeMesh(m);
    expect(isWatertight(after)).toBe(true);
    expect(after.volume).toBeCloseTo(1000, 1);
    expect(inspectMesh(m).solid).toBe(true);
  });

  it('fix all: loose edges, reversed face and a missing face at once', () => {
    const m = new Mesh();
    drawnBox(m, 20, 10, 5);
    eraseFaces(m, [...m.faces.values()].filter((f) => f.normal.x > 0.99));
    m.reverseFace([...m.faces.values()].find((f) => f.normal.z > 0.99)!);
    drawPolyline(m, [v(30, 0, 0), v(40, 0, 0)], false);
    const before = inspectMesh(m);
    expect(before.openEdges).toHaveLength(4);
    expect(before.looseEdges).toHaveLength(1);
    expect(before.reversedFaces).toBe(1);
    const fixed = fixAll(m);
    expect(fixed).toMatchObject({ looseEdges: 1, holesFilled: 1, holesSkipped: 0 });
    expect(fixed.flipped).toBeGreaterThanOrEqual(1);
    expectSolid(m, 1000);
  });

  it('fix all on a clean solid changes nothing', () => {
    const m = new Mesh();
    drawnBox(m);
    const before = JSON.stringify(m.toJSON());
    expect(fixAll(m)).toEqual({ looseEdges: 0, internalFaces: 0, strayFaces: 0, welded: 0, holesFilled: 0, holesSkipped: 0, flipped: 0 });
    expect(JSON.stringify(m.toJSON())).toBe(before);
  });
});

describe('Printability: minimum wall estimate', () => {
  it('measures a 2 mm plate as 2 mm', () => {
    const m = new Mesh();
    drawnBox(m, 30, 20, 2);
    expect(estimateMinWall(m)!.thickness).toBeCloseTo(2, 6);
  });

  it('finds the thin wall of a tube and applies the group transform', () => {
    const m = new Mesh();
    drawnBox(m, 20, 20, 10);
    drawPolyline(m, rect(1.5, 1.5, 18.5, 18.5, 10), true);
    const inner = [...m.faces.values()].find((f) => f.normal.z > 0.99 && f.holes.length === 0 && f.outer.some((p) => p.pos.x === 1.5))!;
    pushPull(m, inner, -10);
    expect(estimateMinWall(m)!.thickness).toBeCloseTo(1.5, 6);
    expect(estimateMinWall(m, Transform.scaling(v(0, 0, 0), v(2, 2, 2)))!.thickness).toBeCloseTo(3, 6);
  });
});
