import { beforeAll, describe, expect, it } from 'vitest';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import { trianglesOf } from '../solids/booleans';
import { Vec3 } from './math';
import { overhangs, rankOrientations, wallThickness } from './printChecks';
import type { Triangle } from './stl';

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

type M = InstanceType<ManifoldToplevel['Manifold']>;
function tris(m: M): Triangle[] {
  const mesh = m.getMesh64();
  return trianglesOf(mesh.vertProperties, mesh.numProp, mesh.triVerts);
}
const cube = (x: number, y: number, z: number, w: number, d: number, h: number) => api.Manifold.cube([w, d, h]).translate([x, y, z]);
const union = (...ms: M[]) => api.Manifold.union(ms);
const area = (ts: Triangle[]) => ts.reduce((s, [a, b, c]) => s + b.sub(a).cross(c.sub(a)).length() / 2, 0);

describe('wall thickness', () => {
  it('finds a 2 mm plate and flags its top and bottom under a 3 mm threshold', () => {
    const r = wallThickness(tris(cube(0, 0, 0, 50, 40, 2)), 3);
    expect(r.thinnest).toBeCloseTo(2, 9);
    expect(r.thinArea).toBeCloseTo(2 * 50 * 40, 6); // top and bottom; the sides are 40 or 50 across
    expect(r.totalArea).toBeCloseTo(2 * 2000 + 2 * 100 + 2 * 80, 6);
    expect(wallThickness(tris(cube(0, 0, 0, 50, 40, 2)), 1.2).thin).toHaveLength(0);
  });

  it('measures a tube wall (24-sided, radii 10 and 8)', () => {
    const tube = api.Manifold.cylinder(20, 10, 10, 24).subtract(api.Manifold.cylinder(30, 8, 8, 24).translate([0, 0, -5]));
    const r = wallThickness(tris(tube), 1.2);
    // Facet to facet straight across: the difference of the apothems.
    expect(r.thinnest).toBeCloseTo(2 * Math.cos(Math.PI / 24), 6);
    expect(r.thin).toHaveLength(0);
    const flagged = wallThickness(tris(tube), 2.5);
    expect(flagged.thinArea / flagged.totalArea).toBeGreaterThan(0.85); // the walls, not the end rings
    expect(flagged.from!.distanceTo(flagged.to!)).toBeCloseTo(flagged.thinnest, 9);
  });

  it('runs on a ~40k-triangle part in reasonable time', () => {
    const ball = api.Manifold.sphere(30, 280).subtract(api.Manifold.sphere(28, 120));
    const t = tris(ball);
    expect(t.length).toBeGreaterThan(30_000);
    const r = wallThickness(t, 1.2);
    expect(r.thinnest).toBeGreaterThan(1.9);
    expect(r.thinnest).toBeLessThan(2.1);
    console.log(`wall check: ${t.length} triangles, ${r.samples} samples, ${r.ms.toFixed(0)} ms`);
    expect(r.ms).toBeLessThan(15_000);
  });
});

describe('overhangs', () => {
  const up = new Vec3(0, 0, 1);

  it('a box on the bed has no overhang and one bed face', () => {
    const r = overhangs(tris(cube(0, 0, 3, 10, 20, 5)), up);
    expect(r.overhangArea).toBe(0);
    expect(r.bedArea).toBeCloseTo(200, 6);
    expect(r.bedFaces).toBe(1);
  });

  it('a bridge needs support under its span only', () => {
    const bridge = union(cube(0, 0, 0, 10, 10, 20), cube(30, 0, 0, 10, 10, 20), cube(0, 0, 20, 40, 10, 5));
    const r = overhangs(tris(bridge), up);
    expect(r.overhangArea).toBeCloseTo(20 * 10, 6);
    expect(r.bedArea).toBeCloseTo(200, 6);
    expect(r.bedFaces).toBe(2);
    expect(area(r.overhang)).toBeCloseTo(r.overhangArea, 9);
  });

  it('pyramids: flat point-down sides overhang, steep ones do not, and the limit is typed', () => {
    const pyramid = (h: number) => api.Manifold.hull([[-10, -10, h], [10, -10, h], [10, 10, h], [-10, 10, h], [0, 0, 0]] as [number, number, number][]);
    const flat = tris(pyramid(5)); // sides 63° from vertical
    const steep = tris(pyramid(20)); // sides 27° from vertical
    const sides = (h: number) => 4 * 0.5 * 20 * Math.hypot(10, h);
    expect(overhangs(flat, up).overhangArea).toBeCloseTo(sides(5), 6);
    expect(overhangs(steep, up).overhangArea).toBe(0);
    expect(overhangs(steep, up, 20).overhangArea).toBeCloseTo(sides(20), 6);
    expect(overhangs(flat, up).bedArea).toBe(0); // it stands on its tip
    // Apex up: nothing hangs, the base is on the bed.
    expect(overhangs(flat, up.negate()).overhangArea).toBe(0);
    expect(overhangs(flat, up.negate()).bedArea).toBeCloseTo(400, 6);
  });

  it('suggests lying an upside-down L flat (least support, most bed contact)', () => {
    // A post with an arm sticking out at the top (Γ), 5 mm thick in y.
    const gamma = union(cube(0, 0, 0, 5, 5, 30), cube(0, 0, 25, 25, 5, 5));
    const t = tris(gamma);
    expect(overhangs(t, up).overhangArea).toBeCloseTo(20 * 5, 6);
    const ranked = rankOrientations(t);
    expect(ranked[0]!.overhangArea).toBe(0);
    expect(['+Y up', '−Y up']).toContain(ranked[0]!.label);
    expect(ranked[0]!.bedArea).toBeCloseTo(5 * 30 + 20 * 5, 6);
    expect(ranked.at(-1)!.overhangArea).toBeGreaterThan(0);
  });
});
