import { describe, expect, it } from 'vitest';
import { parseDocument, serializeDocument } from '../io/document';
import { Transform } from './affine';
import { circlePoints, drawCurve } from './curves';
import { explode, makeGroup } from './groups';
import { Vec3 } from './math';
import type { Instance, Mesh } from './Mesh';
import { flipAlong, mirrorItems } from './mirror';
import { Model } from './Model';
import { drawPolyline } from './ops';
import { pushPull } from './pushpull';
import { buildForeignGeometry } from './scene';
import { analyzeMesh, isWatertight, modelTriangles } from './solid';
import { parseSTL, writeBinarySTL } from './stl';
import { transformVertices } from './transform';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** Extrudes the outline (drawn on z = 0) up by h. */
function prism(m: Mesh, outline: Vec3[], h: number) {
  drawPolyline(m, outline, true);
  const base = [...m.faces.values()].find((f) => f.normal.z < -0.99)!;
  pushPull(m, base, -h);
}

const all = (m: Mesh) => ({ faces: [...m.faces.values()], edges: [...m.edges.values()], instances: [...m.instances.values()] });

/** Signed volume of the whole model's export triangles. */
function exportVolume(model: Model): number {
  let vol = 0;
  for (const [a, b, c] of modelTriangles(model)) vol += a.dot(b.cross(c)) / 6;
  return vol;
}

function expectSolid(m: Mesh, volume: number) {
  expect(m.validate()).toEqual([]);
  const r = analyzeMesh(m);
  expect(isWatertight(r)).toBe(true);
  expect(r.volume).toBeCloseTo(volume, 6);
}

function groupLoose(model: Model, kind: 'group' | 'component' = 'group'): Instance {
  return model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], [...m.instances.values()], kind))!;
}

describe('Transform.mirror', () => {
  it('reflects points in a plane and has determinant -1', () => {
    const t = Transform.mirror(v(5, 0, 0), Vec3.X);
    expect(t.apply(v(7, 3, 2)).equals(v(3, 3, 2))).toBe(true);
    expect(t.apply(v(5, 9, 1)).equals(v(5, 9, 1))).toBe(true);
    expect(t.determinant()).toBeCloseTo(-1, 12);
    expect(t.isMirroring()).toBe(true);
    expect(t.multiply(t).isIdentity()).toBe(true);
    // An oblique plane.
    const o = Transform.mirror(v(1, 1, 1), v(1, 1, 0));
    expect(o.apply(v(1, 1, 5)).equals(v(1, 1, 5))).toBe(true);
    expect(o.apply(v(2, 2, 0)).equals(v(0, 0, 0))).toBe(true);
  });
});

describe('mirroring loose geometry', () => {
  it('mirror in place keeps a box outward and valid', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(10, 0, 20, 5), 3));
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, all(m), v(0, 0, 0), Vec3.X, false));
    const m = model.mesh;
    expectSolid(m, 150);
    const xs = [...m.vertices.values()].map((p) => p.pos.x);
    expect(Math.min(...xs)).toBeCloseTo(-20, 9);
    expect(Math.max(...xs)).toBeCloseTo(-10, 9);
  });

  it('mirror copy of an L-prism makes a second outward solid', () => {
    const model = new Model();
    const L = [v(0, 0), v(10, 0), v(10, 3), v(3, 3), v(3, 8), v(0, 8)];
    model.transact('L', (m) => prism(m, L, 4));
    const area = 10 * 3 + 3 * 5;
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, all(m), v(0, 20, 0), v(0, 1, 0), true));
    expectSolid(model.mesh, 2 * area * 4);
    expect(model.mesh.faces.size).toBe(16);
  });

  it('mirror copy of a half part on the mirror plane joins into one solid (no inner wall)', () => {
    const model = new Model();
    model.transact('Half', (m) => prism(m, rect(0, 0, 10, 6), 2));
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, all(m), v(0, 0, 0), Vec3.X, true));
    const m = model.mesh;
    expectSolid(m, 20 * 6 * 2);
    // The seam faces are gone and the faces either side are merged: a plain box.
    expect(m.faces.size).toBe(6);
    expect(m.edges.size).toBe(12);
  });

  it('a mirrored cylinder keeps its circle centre and stays a solid', () => {
    const model = new Model();
    model.transact('Cylinder', (m) => {
      drawCurve(m, circlePoints(v(20, 5), Vec3.Z, 4, 24), true, { kind: 'circle', center: v(20, 5), normal: Vec3.Z, radius: 4 });
      pushPull(m, [...m.faces.values()][0]!, -6);
    });
    const vol = analyzeMesh(model.mesh).volume;
    expect(vol).toBeGreaterThan(0);
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, all(m), v(0, 0, 0), Vec3.X, true));
    expectSolid(model.mesh, 2 * vol);
    const centers = [...model.mesh.curves.values()].filter((c) => c.center).map((c) => c.center!);
    expect(centers.some((c) => c.distanceTo(v(-20, 5, 0)) < 1e-9)).toBe(true);
    expect(centers.some((c) => c.distanceTo(v(-20, 5, 6)) < 1e-9)).toBe(true);
  });

  it('a negative scale (mirrored scale) re-winds the faces', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(0, 0, 10, 5), 3));
    model.transact('Scale', (m) => transformVertices(m, m.vertices.values(), (p) => Transform.scaling(v(0, 0, 0), v(-2, 1, 1)).apply(p)));
    expectSolid(model.mesh, 300);
  });

  it('undo and redo restore the mirror', () => {
    const model = new Model();
    model.transact('Half', (m) => prism(m, rect(0, 0, 10, 6), 2));
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, all(m), v(0, 0, 0), Vec3.X, true));
    model.undo();
    expectSolid(model.mesh, 120);
    model.redo();
    expectSolid(model.mesh, 240);
  });
});

describe('mirrored groups and components', () => {
  it('a mirror-copied component has a negative determinant and exports outward', () => {
    const model = new Model();
    model.transact('L', (m) => prism(m, [v(2, 0), v(10, 0), v(10, 3), v(5, 3), v(5, 8), v(2, 8)], 4));
    const inst = groupLoose(model, 'component');
    const volume = (8 * 3 + 3 * 5) * 4;
    expect(exportVolume(model)).toBeCloseTo(volume, 6);
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [inst] }, v(0, 0, 0), Vec3.X, true));
    expect(model.mesh.instances.size).toBe(2);
    const copy = [...model.mesh.instances.values()].find((i) => i !== inst)!;
    expect(copy.definition).toBe(inst.definition); // components share their definition
    expect(copy.transform.determinant()).toBeLessThan(0);
    // STL export: both copies outward, total twice the volume, and it survives a write/read.
    expect(exportVolume(model)).toBeCloseTo(2 * volume, 6);
    const back = parseSTL(writeBinarySTL(modelTriangles(model)));
    let vol = 0;
    for (const [a, b, c] of back) vol += a.dot(b.cross(c)) / 6;
    expect(vol).toBeCloseTo(2 * volume, 1);
  });

  it('a group with a nested component mirrors as a whole, outward, and explodes outward', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(0, 0, 4, 4), 4));
    groupLoose(model, 'component');
    model.transact('Box 2', (m) => prism(m, rect(10, 0, 16, 2), 1));
    const outer = groupLoose(model, 'group'); // the loose box and the component, grouped
    const volume = 64 + 12;
    expect(exportVolume(model)).toBeCloseTo(volume, 6);
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [outer] }, v(0, 0, 0), Vec3.Z, false));
    expect(outer.transform.determinant()).toBeLessThan(0);
    expect(exportVolume(model)).toBeCloseTo(volume, 6);
    // Snap geometry (world copies) is outward too.
    for (const part of buildForeignGeometry(model).parts) {
      if (part.mesh.faces.size) expect(analyzeMesh(part.mesh).volume).toBeGreaterThan(0);
    }
    model.transact('Explode', (m, mdl) => explode(mdl, m, outer));
    expect(exportVolume(model)).toBeCloseTo(volume, 6);
    expect(model.mesh.validate()).toEqual([]);
    expect(analyzeMesh(model.mesh).volume).toBeCloseTo(12, 6);
  });

  it('entering a mirrored group gives outward world geometry, and push/pull inside works', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(1, 0, 6, 5), 2));
    const inst = groupLoose(model);
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [inst] }, v(0, 0, 0), Vec3.X, false));
    model.enter(inst.id);
    expectSolid(model.active, 50);
    const top = [...model.active.faces.values()].find((f) => f.normal.z > 0.99)!;
    model.transact('Push/Pull', (m) => pushPull(m, top, 3));
    expectSolid(model.active, 125);
    model.exit();
    const def = model.definitions.get(inst.definition)!;
    expectSolid(def.mesh, 125);
    expect(exportVolume(model)).toBeCloseTo(125, 6);
    const xs = modelTriangles(model).flatMap((t) => t.map((p) => p.x));
    expect(Math.max(...xs)).toBeCloseTo(-1, 9);
  });

  it('Flip Along flips about the selection centre, on world or own axes', () => {
    const model = new Model();
    model.transact('L', (m) => prism(m, [v(0, 0), v(10, 0), v(10, 2), v(2, 2), v(2, 6), v(0, 6)], 1));
    const inst = groupLoose(model);
    model.transact('Rotate', () => {
      inst.transform = Transform.rotation(v(0, 0, 0), Vec3.Z, Math.PI / 2).multiply(inst.transform);
    });
    const before = modelTriangles(model).flatMap((t) => t);
    const box = (pts: Vec3[]) => [Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x)), Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))];
    model.transact('Flip', (m, mdl) => flipAlong(mdl, m, { faces: [], edges: [], instances: [inst] }, 'x'));
    const after = modelTriangles(model).flatMap((t) => t);
    box(after).forEach((x, i) => expect(x).toBeCloseTo(box(before)[i]!, 9)); // same bounding box
    expect(exportVolume(model)).toBeCloseTo((20 + 8) * 1, 6);
    expect(after.some((p) => p.distanceTo(v(-6, 0, 0)) < 1e-9)).toBe(true); // the L's arm moved over
    // Own axes: the group's red axis now points along world green.
    model.transact('Flip own', (m, mdl) => flipAlong(mdl, m, { faces: [], edges: [], instances: [inst] }, 'x', 'own'));
    expect(inst.transform.determinant()).toBeGreaterThan(0);
    const own = modelTriangles(model).flatMap((t) => t);
    box(own).forEach((x, i) => expect(x).toBeCloseTo(box(before)[i]!, 9));
    expect(exportVolume(model)).toBeCloseTo(28, 6);
  });

  it('previewing a group mirror copy, then committing, leaves exactly one copy and no stray definitions', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(1, 0, 6, 5), 2));
    const inst = groupLoose(model);
    const defsBefore = model.definitions.size;
    model.beginPreview();
    for (const x of [0, 1, 2]) {
      model.showPreview((m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [m.instances.get(inst.id)!] }, v(-x, 0, 0), Vec3.X, true));
    }
    model.endPreview();
    expect(model.mesh.instances.size).toBe(1);
    model.transact('Mirror Copy', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [m.instances.get(inst.id)!] }, v(0, 0, 0), Vec3.X, true));
    expect(model.mesh.instances.size).toBe(2);
    const doc = parseDocument(serializeDocument(model.toDocumentJSON(), { unit: 'mm', precision: 2 }));
    const back = new Model();
    back.replace(doc.model);
    expect(back.definitions.size).toBe(defsBefore + 1); // the group copy got its own definition
    expect(exportVolume(back)).toBeCloseTo(100, 6);
    model.undo();
    expect(model.mesh.instances.size).toBe(1);
  });

  it('a mirrored instance round-trips through the .su3d format', () => {
    const model = new Model();
    model.transact('Box', (m) => prism(m, rect(1, 0, 6, 5), 2));
    const inst = groupLoose(model, 'component');
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [inst] }, v(0, 0, 0), Vec3.Y, true));
    const doc = parseDocument(serializeDocument(model.toDocumentJSON(), { unit: 'mm', precision: 2 }));
    const back = new Model();
    back.replace(doc.model);
    const dets = [...back.mesh.instances.values()].map((i) => Math.sign(i.transform.determinant())).sort();
    expect(dets).toEqual([-1, 1]);
    expect(exportVolume(back)).toBeCloseTo(100, 6);
  });
});
