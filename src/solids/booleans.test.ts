import { beforeAll, describe, expect, it } from 'vitest';
import { Transform } from '../core/affine';
import { circlePoints, drawCurve } from '../core/curves';
import { makeGroup } from '../core/groups';
import { buildFromTriangles } from '../core/importMesh';
import { Vec3 } from '../core/math';
import { Mesh, type Instance } from '../core/Mesh';
import { Model } from '../core/Model';
import { eraseFaces, drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { analyzeMesh, isWatertight, modelTriangles } from '../core/solid';
import { parseSTL, writeBinarySTL } from '../core/stl';
import { booleanInstances, checkBodies, type BooleanOp } from './booleans';
import { loadManifold, type ManifoldToplevel } from './manifold';

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** Groups whatever loose geometry the root mesh has. */
function groupLoose(model: Model): Instance {
  return model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], [], 'group'))!;
}

/** A box w × d × h with its low corner at (x, y, z), as a group. */
function boxGroup(model: Model, x: number, y: number, z: number, w: number, d: number, h: number): Instance {
  model.transact('Box', (m) => {
    drawPolyline(m, rect(0, 0, w, d), true);
    pushPull(m, [...m.faces.values()][0]!, -h);
  });
  const inst = groupLoose(model);
  inst.transform = Transform.translation(v(x, y, z)).multiply(inst.transform);
  return inst;
}

/** A 24-sided cylinder (as the Circle tool draws it) standing on z, as a group. */
function cylinderGroup(model: Model, cx: number, cy: number, z: number, r: number, h: number, axis: 'z' | 'x' = 'z'): Instance {
  model.transact('Cylinder', (m) => {
    drawCurve(m, circlePoints(v(0, 0), Vec3.Z, r, 24), true, { kind: 'circle', center: v(0, 0), normal: Vec3.Z, radius: r });
    pushPull(m, [...m.faces.values()][0]!, -h);
  });
  const inst = groupLoose(model);
  let t = Transform.translation(v(cx, cy, z));
  // Lay it along x: rotate the z axis onto x about the base center.
  if (axis === 'x') t = t.multiply(Transform.rotation(v(0, 0, 0), Vec3.Y, Math.PI / 2));
  inst.transform = t.multiply(inst.transform);
  return inst;
}

/** Area of the 24-gon inscribed in a circle of radius r. */
const polyArea = (r: number) => 0.5 * 24 * r * r * Math.sin((2 * Math.PI) / 24);

function run(model: Model, op: BooleanOp, insts: Instance[], keepOriginals = false) {
  return model.transact(op, (m, mdl) => booleanInstances(api, mdl, m, op, insts, { keepOriginals }), { scope: 'all' });
}

/** Checks the result group: valid mesh, watertight, outward, and returns its volume. */
function solidVolume(model: Model, inst: Instance): number {
  const mesh = model.definitions.get(inst.definition)!.mesh;
  expect(mesh.validate()).toEqual([]);
  const r = analyzeMesh(mesh);
  expect(isWatertight(r)).toBe(true);
  return r.volume;
}

/** Volume of a fresh copy of the two bodies under an op (to check A+B-I identities). */
function volumeOf(op: BooleanOp, make: (model: Model) => Instance[]): number {
  const model = new Model();
  const res = run(model, op, make(model));
  return res.instance ? solidVolume(model, res.instance) : 0;
}

describe('solid booleans (Manifold)', () => {
  it('subtract: a cylinder through a box leaves a through-hole', () => {
    const model = new Model();
    const box = boxGroup(model, 0, 0, 0, 40, 30, 10);
    const cyl = cylinderGroup(model, 20, 15, -5, 5, 20);
    const res = run(model, 'subtract', [box, cyl]);
    const vol = solidVolume(model, res.instance!);
    expect(vol).toBeCloseTo(40 * 30 * 10 - polyArea(5) * 10, 6);
    expect(res.volume).toBeCloseTo(vol, 6);
    // Only the result is left, named after the first operand.
    expect([...model.mesh.instances.values()]).toEqual([res.instance]);
    const def = model.definitions.get(res.instance!.definition)!;
    expect(def.name).toBe(model.definitions.get(box.definition)!.name);
    // Top and bottom are single faces with a hole; the bore's 24 walls are soft.
    const flat = [...def.mesh.faces.values()].filter((f) => Math.abs(f.normal.z) > 0.99);
    expect(flat).toHaveLength(2);
    expect(flat.every((f) => f.holes.length === 1)).toBe(true);
    expect(def.mesh.faces.size).toBe(6 + 24);
    expect([...def.mesh.edges.values()].filter((e) => e.soft)).toHaveLength(24);
  });

  it('subtract with exactly coplanar top and bottom faces still cuts through', () => {
    const model = new Model();
    const box = boxGroup(model, 0, 0, 0, 40, 30, 10);
    const cyl = cylinderGroup(model, 20, 15, 0, 5, 10);
    const res = run(model, 'subtract', [box, cyl]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(40 * 30 * 10 - polyArea(5) * 10, 6);
    const def = model.definitions.get(res.instance!.definition)!;
    expect(def.mesh.faces.size).toBe(6 + 24);
  });

  it('subtract: a blind pocket', () => {
    const model = new Model();
    const box = boxGroup(model, 0, 0, 0, 40, 30, 10);
    const cyl = cylinderGroup(model, 20, 15, 6, 5, 10); // 4 mm deep from the top
    const res = run(model, 'subtract', [box, cyl]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(12000 - polyArea(5) * 4, 6);
    const def = model.definitions.get(res.instance!.definition)!;
    // The pocket floor is its own face at z = 6 (world).
    const floor = [...def.mesh.faces.values()].filter((f) => f.normal.z > 0.99 && Math.abs(f.outer[0]!.pos.z - 6) < 1e-6);
    expect(floor).toHaveLength(1);
  });

  it('union of boxes touching face to face is one box with 6 faces', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const b = boxGroup(model, 10, 0, 0, 10, 10, 10);
    const res = run(model, 'union', [a, b]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(2000, 6);
    expect(model.definitions.get(res.instance!.definition)!.mesh.faces.size).toBe(6);
  });

  it('union of overlapping boxes with coplanar tops merges the top into one face', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const b = boxGroup(model, 5, 5, 0, 10, 10, 10);
    const res = run(model, 'union', [a, b]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(2000 - 250, 6);
    const tops = [...model.definitions.get(res.instance!.definition)!.mesh.faces.values()].filter((f) => f.normal.z > 0.99);
    expect(tops).toHaveLength(1);
  });

  it('volumes add up: union = A + B - intersection, subtract = A - intersection (crossing cylinders)', () => {
    const make = (model: Model) => [cylinderGroup(model, 0, 0, -20, 8, 40), cylinderGroup(model, -20, 0, 0, 8, 40, 'x')];
    const a = polyArea(8) * 40;
    const i = volumeOf('intersect', make);
    const u = volumeOf('union', make);
    const s = volumeOf('subtract', make);
    expect(i).toBeGreaterThan(0);
    // A faceted Steinmetz solid is a little smaller than the round one (16/3 r³).
    expect(i).toBeLessThan((16 / 3) * 8 ** 3);
    expect(i).toBeGreaterThan(0.9 * (16 / 3) * 8 ** 3);
    expect(u).toBeCloseTo(a + a - i, 4);
    expect(s).toBeCloseTo(a - i, 4);
  });

  it('a box inside a box subtracts to a hollow part (two shells)', () => {
    const model = new Model();
    const outer = boxGroup(model, 0, 0, 0, 30, 30, 30);
    const inner = boxGroup(model, 10, 10, 10, 10, 10, 10);
    const res = run(model, 'subtract', [outer, inner]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(27000 - 1000, 6);
    expect(model.definitions.get(res.instance!.definition)!.mesh.faces.size).toBe(12);
  });

  it('a group with a nested group counts as one body', () => {
    const model = new Model();
    boxGroup(model, 0, 0, 0, 10, 10, 10);
    boxGroup(model, 20, 0, 0, 10, 10, 10);
    const both = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [...m.instances.values()], 'group'))!;
    const bar = boxGroup(model, -5, 2, 2, 40, 6, 6);
    const res = run(model, 'subtract', [both, bar]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(2000 - 2 * 10 * 6 * 6, 6);
  });

  it('slivers thinner than the weld tolerance collapse instead of breaking the result', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    // Starts 0.0004 mm past a's side: the gap is below TOL (0.001 mm).
    const b = boxGroup(model, 10.0004, 2, 0, 10, 6, 10);
    const res = run(model, 'union', [a, b]);
    // The gap is welded shut (its 0.024 mm³ joins the part), leaving one clean solid of 10 faces.
    expect(solidVolume(model, res.instance!)).toBeCloseTo(1000 + 600, 1);
    expect(model.definitions.get(res.instance!.definition)!.mesh.faces.size).toBe(10);
    // Nearly-coplanar top (0.0003 mm higher) subtracted: no sliver faces left behind.
    const model2 = new Model();
    const c = boxGroup(model2, 0, 0, 0, 10, 10, 10);
    const d = boxGroup(model2, 2, 2, 5.0003, 6, 6, 5);
    const res2 = run(model2, 'subtract', [c, d]);
    expect(solidVolume(model2, res2.instance!)).toBeCloseTo(1000 - 180, 1);
  });

  it('intersect of separate bodies is empty and changes nothing', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const b = boxGroup(model, 50, 0, 0, 10, 10, 10);
    const res = run(model, 'intersect', [a, b]);
    expect(res.instance).toBeNull();
    expect(model.mesh.instances.size).toBe(2);
  });

  it('keep originals leaves the operands; undo is one step', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const b = boxGroup(model, 5, 0, 0, 10, 10, 10);
    run(model, 'union', [a, b], true);
    expect(model.mesh.instances.size).toBe(3);
    expect(model.undo()).toBe('union');
    expect(model.mesh.instances.size).toBe(2);
    run(model, 'union', [a, b]);
    expect(model.mesh.instances.size).toBe(1);
    model.undo();
    expect([...model.mesh.instances.keys()].sort()).toEqual([a.id, b.id].sort());
  });

  it('refuses a body that is not watertight, saying which one', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10);
    const b = boxGroup(model, 5, 0, 0, 10, 10, 10);
    const bDef = model.definitions.get(b.definition)!;
    model.transact('Open', () => eraseFaces(bDef.mesh, [[...bDef.mesh.faces.values()].find((f) => f.normal.z > 0.99)!]), { scope: 'all' });
    const problems = checkBodies(model, [a, b]);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toMatch(new RegExp(`^${bDef.name} is not watertight: 4 open edges`));
    expect(() => run(model, 'union', [a, b])).toThrow(/not watertight/);
    expect(model.mesh.instances.size).toBe(2);
  });

  it('works inside an open group (results stay in place)', () => {
    const model = new Model();
    boxGroup(model, 0, 0, 0, 10, 10, 10);
    boxGroup(model, 5, 0, 0, 10, 10, 10);
    const outer = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [...m.instances.values()], 'group'))!;
    outer.transform = Transform.translation(v(100, 0, 0)).multiply(outer.transform);
    model.enter(outer.id);
    const [x, y] = [...model.active.instances.values()];
    const res = run(model, 'intersect', [x!, y!]);
    expect(solidVolume(model, res.instance!)).toBeCloseTo(500, 6);
    model.exitAll();
    const world = modelTriangles(model);
    const minX = Math.min(...world.flatMap((t) => t.map((p) => p.x)));
    expect(minX).toBeCloseTo(105, 6);
  });

  it('STL round trip of a boolean result keeps its volume', () => {
    const model = new Model();
    const box = boxGroup(model, 0, 0, 0, 40, 30, 10);
    const cyl = cylinderGroup(model, 20, 15, -5, 5, 20);
    const res = run(model, 'subtract', [box, cyl]);
    const vol = solidVolume(model, res.instance!);
    const back = new Mesh();
    buildFromTriangles(back, parseSTL(writeBinarySTL(modelTriangles(model))));
    const r = analyzeMesh(back);
    expect(isWatertight(r)).toBe(true);
    expect(r.volume).toBeCloseTo(vol, 1); // float32 in the file
  });
});
