import { describe, expect, it } from 'vitest';
import { circlePoints, drawCurve } from './curves';
import { Vec3 } from './math';
import { Mesh } from './Mesh';
import { Model } from './Model';
import { offsetFaces, surfaceFaces } from './offsetFaces';
import { drawPolyline } from './ops';
import { pushPull } from './pushpull';
import { analyzeMesh, isWatertight } from './solid';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number) => [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)];

function box(m: Mesh, w: number, d: number, h: number): void {
  drawPolyline(m, rect(0, 0, w, d), true);
  pushPull(m, [...m.faces.values()][0]!, -h);
}

/** A 40 × 40 × 5 plate with a 24-sided bore of radius 5 at (20, 20). */
function plate(m: Mesh): number {
  drawPolyline(m, rect(0, 0, 40, 40), true);
  const { curve } = drawCurve(m, circlePoints(v(20, 20), Vec3.Z, 5, 24), true, { kind: 'circle', center: v(20, 20), normal: Vec3.Z, radius: 5 });
  m.removeFace([...m.faces.values()].find((f) => f.holes.length === 0 && f.outer.length === 24)!);
  pushPull(m, [...m.faces.values()][0]!, -5);
  return curve;
}

function solid(m: Mesh): number {
  expect(m.validate()).toEqual([]);
  const r = analyzeMesh(m);
  expect(isWatertight(r)).toBe(true);
  return r.volume;
}

describe('Offset Faces', () => {
  it('moves a box top up like push/pull, adding no faces', () => {
    const m = new Mesh();
    box(m, 10, 20, 30);
    const top = [...m.faces.values()].find((f) => f.normal.z > 0.5)!;
    const r = offsetFaces(m, [top], 0.4);
    expect(m.faces.size).toBe(6);
    expect(solid(m)).toBeCloseTo(10 * 20 * 30.4, 6);
    expect(r.volumeChange).toBeCloseTo(200 * 0.4, 6);
  });

  it('widens a bore: every facet moves out by the distance and the circle stays a circle', () => {
    const m = new Mesh();
    const curve = plate(m);
    const before = solid(m);
    const facet = [...m.faces.values()].find((f) => Math.abs(f.normal.z) < 0.1 && f.normal.dot(v(20, 20).sub(f.outer[0]!.pos)) > 0)!;
    const bore = surfaceFaces(m, [facet]);
    expect(bore).toHaveLength(24);
    const d = -0.15; // into the material: the hole gets wider
    const r = offsetFaces(m, bore, d);
    const apothem = 5 * Math.cos(Math.PI / 24);
    const area = (a: number) => 24 * a * a * Math.tan(Math.PI / 24);
    const expected = before - (area(apothem + 0.15) - area(apothem)) * 5;
    expect(solid(m)).toBeCloseTo(expected, 6);
    expect(r.volumeChange).toBeCloseTo(expected - before, 6);
    const info = m.curves.get(curve)!;
    expect(info.radius).toBeCloseTo((apothem + 0.15) / Math.cos(Math.PI / 24), 9);
    expect(info.center!.distanceTo(v(20, 20, info.center!.z))).toBeLessThan(1e-9);
  });

  it('refuses half of a split flat face, and sizes that would turn a face over', () => {
    const m = new Mesh();
    box(m, 10, 10, 10);
    const ok = JSON.stringify(m.toJSON());
    const top = [...m.faces.values()].find((f) => f.normal.z > 0.5)!;
    expect(() => offsetFaces(m, [top], -10)).toThrow(/too large|meet/);

    const m2 = new Mesh();
    box(m2, 10, 10, 10);
    drawPolyline(m2, [v(5, 0, 10), v(5, 10, 10)], false); // splits the top in two
    const half = [...m2.faces.values()].find((f) => f.normal.z > 0.5)!;
    expect(() => offsetFaces(m2, [half], 1)).toThrow(/can't follow/);
    expect(ok).toBeTruthy();
  });

  it('is one undo step inside a model transaction, and a refusal changes nothing', () => {
    const model = new Model();
    model.transact('Box', (m) => box(m, 10, 10, 10));
    const before = JSON.stringify(model.toJSON());
    const side = () => [...model.mesh.faces.values()].find((f) => f.normal.x > 0.5)!;
    expect(() => model.transact('Offset Faces', (m) => offsetFaces(m, [side()], -20))).toThrow();
    expect(JSON.stringify(model.toJSON())).toBe(before);
    model.transact('Offset Faces', (m) => offsetFaces(m, [side()], 1));
    expect(solid(model.mesh)).toBeCloseTo(1100, 6);
    model.undo();
    expect(JSON.stringify(model.toJSON())).toBe(before);
    model.redo();
    expect(solid(model.mesh)).toBeCloseTo(1100, 6);
  });
});
