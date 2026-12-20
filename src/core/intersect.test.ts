import { describe, expect, it } from 'vitest';
import { Transform } from './affine';
import { makeGroup } from './groups';
import { facePolygon, intersectFaces, lineIntervals, polygonIntersections, type IntersectMode } from './intersect';
import { closestPointOnSegment, TOL, Vec3 } from './math';
import type { Instance, Mesh } from './Mesh';
import { Model } from './Model';
import { drawPolyline } from './ops';
import { pushPull } from './pushpull';
import { analyzeMesh, isWatertight } from './solid';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** A w × d × h box group with its low corner at (x, y, z), drawn apart from the existing loose geometry. */
function boxGroup(model: Model, x: number, y: number, z: number, w: number, d: number, h: number): Instance {
  const far = 1000;
  const before = new Set(model.active.faces.values());
  model.transact('Box', (m) => {
    drawPolyline(m, rect(far, far, far + w, far + d), true);
    pushPull(m, [...m.faces.values()].find((f) => !before.has(f))!, -h);
  });
  const faces = [...model.active.faces.values()].filter((f) => !before.has(f));
  const inst = model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, faces, [], [], 'group'))!;
  // Placed inside a transaction, so the model's cached JSON stays in step.
  model.transact('Place', () => {
    inst.transform = Transform.translation(v(x - far, y - far, z)).multiply(inst.transform);
  });
  return inst;
}

const meshOf = (model: Model, inst: Instance): Mesh => model.definitions.get(inst.definition)!.mesh;

/** No vertex lies on the inside of an edge it isn't an end of (T-junctions leave cracks in the surface). */
function tJunctions(m: Mesh): string[] {
  const out: string[] = [];
  for (const e of m.edges.values()) {
    for (const w of m.vertices.values()) {
      if (e.has(w)) continue;
      const { point, t } = closestPointOnSegment(w.pos, e.v0.pos, e.v1.pos);
      if (t > 0 && t < 1 && point.distanceTo(w.pos) <= TOL) out.push(`vertex ${w.id} on edge ${e.id}`);
    }
  }
  return out;
}

function expectSolidMesh(m: Mesh, volume: number): void {
  expect(m.validate()).toEqual([]);
  expect(tJunctions(m)).toEqual([]);
  const r = analyzeMesh(m);
  expect(isWatertight(r)).toBe(true);
  expect(r.volume).toBeCloseTo(volume, 6);
}

function run(model: Model, mode: IntersectMode, sel: { faces?: Mesh['faces'] extends Map<number, infer F> ? F[] : never; instances?: Instance[] }) {
  return model.transact('Intersect Faces', (_m, mdl) => intersectFaces(mdl, mode, { faces: sel.faces ?? [], instances: sel.instances ?? [] }), { scope: 'all' });
}

describe('face/face intersection', () => {
  it('a line through a square: interior and boundary runs', () => {
    const model = new Model();
    model.transact('Square', (m) => drawPolyline(m, rect(0, 0, 10, 10), true));
    const p = facePolygon([...model.mesh.faces.values()][0]!);
    expect(lineIntervals(p, v(-5, 5), v(1, 0))).toEqual([[5, 15]]);
    // Exactly along the bottom and top edges: both count (closed polygon).
    expect(lineIntervals(p, v(-5, 0), v(1, 0))).toEqual([[5, 15]]);
    expect(lineIntervals(p, v(-5, 10), v(1, 0))).toEqual([[5, 15]]);
    expect(lineIntervals(p, v(-5, 11), v(1, 0))).toEqual([]);
  });

  it('crossing squares meet along one segment; parallel ones not at all', () => {
    const model = new Model();
    model.transact('Squares', (m) => {
      drawPolyline(m, rect(0, 0, 10, 10), true);
      drawPolyline(m, [v(5, -5, -5), v(5, 15, -5), v(5, 15, 5), v(5, -5, 5)], true);
      drawPolyline(m, rect(20, 0, 30, 10, 3), true);
    });
    const [a, b, c] = [...model.mesh.faces.values()].map((f) => facePolygon(f)) as [ReturnType<typeof facePolygon>, ReturnType<typeof facePolygon>, ReturnType<typeof facePolygon>];
    const segs = polygonIntersections(a, b);
    expect(segs).toHaveLength(1);
    const [p, q] = segs[0]!;
    expect(Math.min(p.y, q.y)).toBeCloseTo(0, 9);
    expect(Math.max(p.y, q.y)).toBeCloseTo(10, 9);
    expect(p.x).toBeCloseTo(5, 9);
    expect(polygonIntersections(a, c)).toEqual([]);
  });
});

describe('Intersect Faces', () => {
  it('with selection: two crossing boxes get the cut lines in both groups, still valid solids', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 20, 20, 20);
    const b = boxGroup(model, 10, 5, 5, 20, 10, 10); // pokes out through A's x=20 side
    const result = run(model, 'selection', { instances: [a, b] });
    expect(result.meshes).toBe(2);
    expect(result.edges).toBeGreaterThan(0);
    const ma = meshOf(model, a);
    const mb = meshOf(model, b);
    // A's x=20 side is split: a square cut where B passes through it.
    expect(ma.faces.size).toBe(7);
    // B's four long sides are each split where they cross A's side.
    expect(mb.faces.size).toBe(10);
    expectSolidMesh(ma, 8000);
    expectSolidMesh(mb, 2000);
  });

  it('with model: the selected group and the loose geometry are cut, an unselected group is left alone', () => {
    const model = new Model();
    model.transact('Plate', (m) => drawPolyline(m, rect(-10, -10, 40, 40), true));
    const box = boxGroup(model, 0, 0, 0, 10, 10, 10); // stands on the plate
    const other = boxGroup(model, 20, 20, -5, 10, 10, 10); // passes through the plate
    const before = JSON.stringify(meshOf(model, other).toJSON());
    run(model, 'model', { instances: [box] });
    // The footprint of the selected box is imprinted on the plate. The other box
    // crosses the plate too, but neither of them is selected, so that isn't cut.
    expect(model.mesh.validate()).toEqual([]);
    expect(tJunctions(model.mesh)).toEqual([]);
    expect(model.mesh.faces.size).toBe(2);
    expect(JSON.stringify(meshOf(model, other).toJSON())).toBe(before);
    expectSolidMesh(meshOf(model, box), 1000);
  });

  it('with context: only the loose geometry around counts, not other groups', () => {
    const model = new Model();
    model.transact('Plate', (m) => drawPolyline(m, rect(-10, -10, 40, 40, 5), true));
    const box = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const other = boxGroup(model, 5, 5, 2, 10, 10, 10); // overlaps the box
    run(model, 'context', { instances: [box] });
    const mb = meshOf(model, box);
    // The plate cuts a ring round the box's sides; the other group is ignored.
    expect(mb.faces.size).toBe(10);
    expectSolidMesh(mb, 1000);
    expect(meshOf(model, other).faces.size).toBe(6);
    // The plate gets the box's outline as a hole + a new face inside it.
    expect(model.mesh.faces.size).toBe(2);
    expect(model.mesh.validate()).toEqual([]);
  });

  it('with selection: loose faces in the active mesh crossing each other', () => {
    const model = new Model();
    model.transact('Faces', (m) => {
      drawPolyline(m, rect(0, 0, 10, 10), true);
      // A vertical square drawn apart from the floor square, then moved through it.
      drawPolyline(m, [v(5, -5, -5), v(5, 15, -5), v(5, 15, 5), v(5, -5, 5)], true);
    });
    const faces = [...model.mesh.faces.values()];
    expect(faces).toHaveLength(2);
    run(model, 'selection', { faces });
    // The floor square is cut in two. The vertical square isn't: the cut ends inside
    // it, so the new edge only borders the floor's two halves.
    expect(model.mesh.faces.size).toBe(3);
    expect([...model.mesh.edges.values()].filter((e) => e.faces.size === 0)).toHaveLength(0);
    expect(model.mesh.validate()).toEqual([]);
    expect(tJunctions(model.mesh)).toEqual([]);
  });

  it('nothing selected changes nothing, and the operation is one undo step', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 20, 20, 20);
    const b = boxGroup(model, 10, 5, 5, 20, 10, 10);
    const before = JSON.stringify(model.toJSON());
    expect(run(model, 'model', {})).toEqual({ edges: 0, meshes: 0 });
    expect(JSON.stringify(model.toJSON())).toBe(before);
    run(model, 'model', { instances: [a] });
    expect(meshOf(model, a).faces.size).toBe(7);
    expect(meshOf(model, b).faces.size).toBe(6); // not selected: only a cutter
    model.undo();
    expect(JSON.stringify(model.toJSON())).toBe(before);
  });

  it('works inside an open group (the group being edited is the context)', () => {
    const model = new Model();
    const outer = boxGroup(model, 100, 0, 0, 1, 1, 1);
    model.enter(outer.id);
    model.transact('Plate', (m) => drawPolyline(m, rect(90, -10, 130, 30, 0.5), true));
    const box = boxGroup(model, 105, 0, 0, 10, 10, 10);
    run(model, 'model', { instances: [box] });
    const mb = meshOf(model, box);
    expect(mb.faces.size).toBe(10);
    expectSolidMesh(mb, 1000);
    expect(model.active.validate()).toEqual([]);
  });
});
