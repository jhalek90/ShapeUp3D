import { beforeAll, describe, expect, it } from 'vitest';
import { Transform } from '../core/affine';
import { circlePoints, drawCurve } from '../core/curves';
import { makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import { Model } from '../core/Model';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { analyzeMesh, isWatertight } from '../core/solid';
import { triangulateFace } from '../core/triangulate';
import { addResultGroup, trianglesOf } from './booleans';
import { loadManifold, type ManifoldToplevel } from './manifold';
import { offsetSolid, shellSolid } from './printOffset';

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number) => [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)];

function groupLoose(model: Model): Instance {
  return model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], [], 'group'))!;
}

function boxGroup(model: Model, w: number, d: number, h: number, at = v(0, 0)): Instance {
  model.transact('Box', (m) => {
    drawPolyline(m, rect(0, 0, w, d), true);
    pushPull(m, [...m.faces.values()][0]!, -h);
  });
  const inst = groupLoose(model);
  model.transact('Place', () => (inst.transform = Transform.translation(at).multiply(inst.transform)));
  return inst;
}

/** A 24-sided cylinder of radius r (circumradius), height h. */
function cylinderGroup(model: Model, r: number, h: number): Instance {
  model.transact('Cylinder', (m) => {
    drawCurve(m, circlePoints(v(0, 0), Vec3.Z, r, 24), true, { kind: 'circle', center: v(0, 0), normal: Vec3.Z, radius: r });
    pushPull(m, [...m.faces.values()][0]!, -h);
  });
  return groupLoose(model);
}

/** A w × w × h plate with a 24-sided through-hole of radius r in the middle. */
function plateWithHole(model: Model, w: number, h: number, r: number): Instance {
  model.transact('Plate', (m) => {
    drawPolyline(m, rect(0, 0, w, w), true);
    drawCurve(m, circlePoints(v(w / 2, w / 2), Vec3.Z, r, 24), true, { kind: 'circle', center: v(w / 2, w / 2), normal: Vec3.Z, radius: r });
    const disc = [...m.faces.values()].find((f) => f.holes.length === 0 && f.outer.length === 24)!;
    m.removeFace(disc);
    pushPull(m, [...m.faces.values()][0]!, -h);
  });
  return groupLoose(model);
}

/** Checks the group is a valid watertight solid and returns its volume. */
function solidVolume(model: Model, inst: Instance): number {
  const mesh = model.definitions.get(inst.definition)!.mesh;
  expect(mesh.validate()).toEqual([]);
  const r = analyzeMesh(mesh);
  expect(isWatertight(r)).toBe(true);
  return r.volume;
}

/**
 * Steiner's formula for a convex polyhedron grown by a ball of radius d:
 * V + A·d + ½·Σ(edge length × exterior angle)·d² + 4/3·π·d³.
 */
function steiner(mesh: Mesh, d: number): number {
  const r = analyzeMesh(mesh);
  let area = 0;
  for (const f of mesh.faces.values()) for (const [a, b, c] of triangulateFace(f)) area += b.sub(a).cross(c.sub(a)).length() / 2;
  let m = 0;
  for (const e of mesh.edges.values()) {
    const [f, g] = [...e.faces];
    if (!f || !g) continue;
    m += e.length * Math.acos(Math.max(-1, Math.min(1, f.normal.dot(g.normal))));
  }
  return r.volume + area * d + 0.5 * m * d * d + (4 / 3) * Math.PI * d ** 3;
}

const polyArea = (r: number) => 0.5 * 24 * r * r * Math.sin((2 * Math.PI) / 24);

const offset = (model: Model, inst: Instance, d: number, keepOriginal = false) =>
  model.transact('Offset', (m, mdl) => offsetSolid(api, mdl, m, inst, d, { keepOriginal }), { scope: 'all' });
const shell = (model: Model, inst: Instance, wall: number, drainHole = 0) =>
  model.transact('Shell', (m, mdl) => shellSolid(api, mdl, m, inst, wall, { drainHole }), { scope: 'all' });

describe('Offset Solid', () => {
  it('grows a box by the print clearance (Steiner formula, rounded edges)', () => {
    const model = new Model();
    const box = boxGroup(model, 10, 20, 30, v(5, 5, 0));
    const exact = 10 * 20 * 30 + 2 * 0.2 * (200 + 600 + 300) + Math.PI * 0.04 * 60 + (4 / 3) * Math.PI * 0.008;
    const r = offset(model, box, 0.2);
    const vol = solidVolume(model, r.instance);
    expect(r.before).toBeCloseTo(6000, 6);
    expect(Math.abs(vol - exact)).toBeLessThan(0.5);
    expect(vol).toBeLessThanOrEqual(exact + 1e-6); // the faceted ball sits inside the true one
    expect(vol).toBeLessThan(10.4 * 20.4 * 30.4); // (a+2d)… less the rounded edges and corners
    expect(vol).toBeGreaterThan(10.4 * 20.4 * 30.4 - 3);
    expect(model.mesh.instances.size).toBe(1); // the original is replaced
  });

  it('shrinks a box exactly (inward offsets keep sharp convex corners)', () => {
    const model = new Model();
    const box = boxGroup(model, 10, 20, 30);
    const r = offset(model, box, -0.25);
    expect(solidVolume(model, r.instance)).toBeCloseTo(9.5 * 19.5 * 29.5, 5);
  });

  it('grows a 24-sided cylinder by its Steiner volume', () => {
    const model = new Model();
    const cyl = cylinderGroup(model, 6, 12);
    const expected = steiner(model.definitions.get(cyl.definition)!.mesh, 0.5);
    const r = offset(model, cyl, 0.5, true);
    const vol = solidVolume(model, r.instance);
    expect(vol).toBeLessThanOrEqual(expected + 1e-6);
    expect((expected - vol) / expected).toBeLessThan(2e-3); // the 16-segment ball's facets
    expect(model.mesh.instances.size).toBe(2); // original kept
  });

  it('shrinking a plate opens its bore by the distance', () => {
    const model = new Model();
    const plate = plateWithHole(model, 40, 5, 5);
    const before = solidVolume(model, plate);
    expect(before).toBeCloseTo((1600 - polyArea(5)) * 5, 6);
    const d = 0.2;
    const r = offset(model, plate, -d);
    const vol = solidVolume(model, r.instance);
    // Outside: sharp shrink. Hole: the 24-gon grown by d (rounded at its corners).
    const perimeter = 24 * 2 * 5 * Math.sin(Math.PI / 24);
    const hole = polyArea(5) + perimeter * d + Math.PI * d * d;
    const expected = ((40 - 2 * d) ** 2 - hole) * (5 - 2 * d);
    expect(Math.abs(vol - expected)).toBeLessThan(0.5);
  });

  it('refuses a zero distance, a shrink that leaves nothing, and open bodies; undo/redo work', () => {
    const model = new Model();
    const box = boxGroup(model, 10, 10, 4);
    const before = JSON.stringify(model.toJSON());
    expect(() => offset(model, box, 0)).toThrow(/other than 0/);
    expect(() => offset(model, box, -2)).toThrow(/leave nothing/);
    expect(JSON.stringify(model.toJSON())).toBe(before);

    const r = offset(model, box, 1);
    expect(model.mesh.instances.has(box.id)).toBe(false);
    expect(model.undo()).toBe('Offset');
    expect(JSON.stringify(model.toJSON())).toBe(before);
    expect(model.redo()).toBe('Offset');
    expect(model.mesh.instances.has(r.instance.id)).toBe(true);

    // An open box (top face erased) is not a solid.
    const open = new Model();
    const b = boxGroup(open, 10, 10, 4);
    const mesh = open.definitions.get(b.definition)!.mesh;
    open.transact('Erase top', () => mesh.removeFace([...mesh.faces.values()].find((f) => f.normal.z > 0.5)!), { scope: 'all' });
    expect(() => offset(open, b, 0.2)).toThrow(/not watertight/);
  });
});

describe('Shell / hollow', () => {
  it('hollows a box: volume = outer minus inner, watertight with a closed void', () => {
    const model = new Model();
    const box = boxGroup(model, 20, 30, 40);
    const r = shell(model, box, 2);
    const vol = solidVolume(model, r.instance);
    expect(vol).toBeCloseTo(20 * 30 * 40 - 16 * 26 * 36, 4);
    expect(r.cavity).toBeCloseTo(16 * 26 * 36, 4);
    expect(r.before - r.cavity).toBeCloseTo(vol, 4);
  });

  it('hollows a cylinder and adds a drain hole through the bottom when asked', () => {
    const model = new Model();
    const cyl = cylinderGroup(model, 10, 20);
    const plain = shell(model, cyl, 1.5);
    const plainVol = solidVolume(model, plain.instance);
    expect(plainVol).toBeCloseTo(plain.before - plain.cavity, 3);
    model.undo();
    const drained = shell(model, cyl, 1.5, 3);
    const vol = solidVolume(model, drained.instance);
    // The hole removes about a 3 mm disc through the 1.5 mm bottom wall.
    const removed = plainVol - vol;
    expect(removed).toBeGreaterThan(Math.PI * 1.5 ** 2 * 1.5 * 0.9);
    expect(removed).toBeLessThan(Math.PI * 1.5 ** 2 * 1.5 * 1.05);
  });

  it('drills the drain hole under the floor of a U-shaped void, not under its empty middle', () => {
    const model = new Model();
    const cube = (x: number, w: number, h: number) => api.Manifold.cube([w, 12, h]).translate([x, 0, 0]);
    const u = api.Manifold.union([cube(0, 10, 30), cube(30, 10, 30), api.Manifold.cube([40, 12, 6]).translate([0, 0, 24])]);
    const m = u.getMesh64();
    const bridge = model.transact('Bridge', (mesh, mdl) => addResultGroup(mdl, mesh, trianglesOf(m.vertProperties, m.numProp, m.triVerts), 'Bridge', 'Bridge'), { scope: 'all' });
    const plain = solidVolume(model, shell(model, bridge, 2).instance);
    model.undo();
    const drained = solidVolume(model, shell(model, bridge, 2, 3).instance);
    expect(plain - drained).toBeGreaterThan(Math.PI * 1.5 ** 2 * 2 * 0.9);
  });

  it('refuses walls of half the smallest size or more', () => {
    const model = new Model();
    const box = boxGroup(model, 30, 30, 6);
    const before = JSON.stringify(model.toJSON());
    expect(() => shell(model, box, 3)).toThrow(/too thick.*under 3 mm/);
    expect(() => shell(model, box, 0)).toThrow(/greater than 0/);
    expect(JSON.stringify(model.toJSON())).toBe(before);
    expect(solidVolume(model, shell(model, box, 2.9).instance)).toBeCloseTo(30 * 30 * 6 - 24.2 * 24.2 * 0.2, 3);
  });
});
