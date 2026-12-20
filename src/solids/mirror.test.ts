import { beforeAll, describe, expect, it } from 'vitest';
import { makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Instance } from '../core/Mesh';
import { mirrorItems } from '../core/mirror';
import { Model } from '../core/Model';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { analyzeMesh, isWatertight, modelTriangles } from '../core/solid';
import { booleanInstances, checkBodies } from './booleans';
import { loadManifold, type ManifoldToplevel } from './manifold';

// Booleans with mirrored (negative-determinant) groups and components, and the
// symmetric-modelling workflow: model half a part, mirror-copy it, union.

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);

function shoelace(pts: Vec3[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

/**
 * Half of a faucet ring (x ≥ 0): a half annulus (outer r 20, inner r 14, 24-gon
 * spacing) with one arm sticking out along +x (6 wide, to x = 35). The cut ends lie
 * on the x = 0 plane.
 */
function halfRingOutline(): Vec3[] {
  const R = 20;
  const r = 14;
  const w = 3;
  const out: Vec3[] = [];
  const steps = 12;
  const at = (rad: number, k: number) => {
    const a = -Math.PI / 2 + (Math.PI * k) / steps;
    return v(Math.abs(Math.cos(a)) < 1e-12 ? 0 : rad * Math.cos(a), rad * Math.sin(a));
  };
  for (let k = 0; k <= steps; k++) {
    const p = at(R, k);
    if (k === steps / 2) {
      // The arm, in place of the outer point at angle 0.
      const x0 = Math.sqrt(R * R - w * w) - 1; // dips into the ring so the arm is attached
      out.push(v(x0, -w), v(35, -w), v(35, w), v(x0, w));
      continue;
    }
    out.push(p);
  }
  for (let k = steps; k >= 0; k--) out.push(at(r, k));
  return out;
}

function groupLoose(model: Model, kind: 'group' | 'component' = 'group'): Instance {
  return model.transact('Make Group', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], [], kind))!;
}

describe('booleans with mirrored instances', () => {
  it('half faucet ring + its mirror copy, unioned, is one watertight solid of twice the volume', () => {
    const model = new Model();
    const outline = halfRingOutline();
    const h = 5;
    model.transact('Half ring', (m) => {
      drawPolyline(m, outline, true);
      const base = [...m.faces.values()][0]!;
      pushPull(m, base, base.normal.z < 0 ? -h : h);
    });
    const half = shoelace(outline) * h;
    expect(analyzeMesh(model.mesh).volume).toBeCloseTo(half, 6);
    const a = groupLoose(model, 'component');
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [a] }, v(0, 0, 0), Vec3.X, true));
    const b = [...model.mesh.instances.values()].find((i) => i !== a)!;
    expect(b.transform.determinant()).toBeLessThan(0);
    expect(checkBodies(model, [a, b])).toEqual([]);
    const res = model.transact('Union', (m, mdl) => booleanInstances(api, mdl, m, 'union', [a, b]), { scope: 'all' });
    const mesh = model.definitions.get(res.instance!.definition)!.mesh;
    expect(mesh.validate()).toEqual([]);
    const report = analyzeMesh(mesh);
    expect(isWatertight(report)).toBe(true);
    expect(report.volume).toBeCloseTo(2 * half, 3);
    // Exported, it's outward with the same volume.
    let vol = 0;
    for (const [p, q, s] of modelTriangles(model)) vol += p.dot(q.cross(s)) / 6;
    expect(vol).toBeCloseTo(2 * half, 3);
    // The mirrored arm reaches out to x = -35.
    const t = res.instance!.transform;
    expect([...mesh.vertices.values()].some((p) => Math.abs(t.apply(p.pos).x + 35) < 1e-6)).toBe(true);
  });

  it('subtract with a mirrored tool body cuts the mirrored place', () => {
    const model = new Model();
    model.transact('Plate', (m) => {
      drawPolyline(m, [v(-20, -10), v(20, -10), v(20, 10), v(-20, 10)], true);
      pushPull(m, [...m.faces.values()][0]!, -4);
    });
    const plate = groupLoose(model);
    model.transact('Peg', (m) => {
      drawPolyline(m, [v(10, -2, -1), v(14, -2, -1), v(14, 2, -1), v(10, 2, -1)], true);
      const f = [...m.faces.values()][0]!;
      pushPull(m, f, f.normal.z < 0 ? -6 : 6);
    });
    const peg = groupLoose(model);
    model.transact('Mirror', (m, mdl) => mirrorItems(mdl, m, { faces: [], edges: [], instances: [peg] }, v(0, 0, 0), Vec3.X, false));
    expect(peg.transform.determinant()).toBeLessThan(0);
    const res = model.transact('Subtract', (m, mdl) => booleanInstances(api, mdl, m, 'subtract', [plate, peg]), { scope: 'all' });
    const mesh = model.definitions.get(res.instance!.definition)!.mesh;
    expect(isWatertight(analyzeMesh(mesh))).toBe(true);
    expect(analyzeMesh(mesh).volume).toBeCloseTo(40 * 20 * 4 - 4 * 4 * 4, 6);
    // The hole is on the mirrored side (x between -14 and -10), not the original side.
    const world = res.instance!.transform;
    const xs = [...mesh.vertices.values()].map((p) => world.apply(p.pos)).filter((p) => Math.abs(p.y) < 2.5 && Math.abs(p.x) < 19);
    expect(xs.length).toBeGreaterThan(0);
    expect(xs.every((p) => p.x < 0)).toBe(true);
  });
});
