import { beforeAll, describe, expect, it } from 'vitest';
import { Transform } from '../core/affine';
import { copyInstance, makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import { Model } from '../core/Model';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { booleanInstances, type BooleanOp } from '../solids/booleans';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import { materialsForExport, type ExportObject, type MaterialsForExport } from './materialsForExport';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** A w × d × h box with its low corner at the origin of the active mesh. */
function box(m: Mesh, w = 10, d = 10, h = 10) {
  drawPolyline(m, rect(0, 0, w, d), true);
  pushPull(m, [...m.faces.values()][0]!, -h);
}

/** Groups the root mesh's loose geometry, and its instances too with `withInstances`. */
function groupAll(model: Model, withInstances = false): Instance {
  return model.transact('Make Group', (m, mdl) =>
    makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], withInstances ? [...m.instances.values()] : [], 'group'),
  )!;
}

/** A box group placed at (x, y, z), optionally painted as a whole. */
function boxGroup(model: Model, x: number, y: number, z: number, w: number, d: number, h: number, material?: string): Instance {
  model.transact('Box', (m) => box(m, w, d, h));
  const inst = groupAll(model);
  model.transact('Place', () => {
    inst.transform = Transform.translation(v(x, y, z)).multiply(inst.transform);
    if (material) inst.material = material;
  });
  return inst;
}

const point = (o: ExportObject, i: number) => v(o.vertices[3 * i]!, o.vertices[3 * i + 1]!, o.vertices[3 * i + 2]!);

function triangles(o: ExportObject): [Vec3, Vec3, Vec3][] {
  const out: [Vec3, Vec3, Vec3][] = [];
  for (let t = 0; t < o.triangles.length; t += 3) out.push([point(o, o.triangles[t]!), point(o, o.triangles[t + 1]!), point(o, o.triangles[t + 2]!)]);
  return out;
}

function signedVolume(o: ExportObject): number {
  return triangles(o).reduce((s, [a, b, c]) => s + a.dot(b.cross(c)) / 6, 0);
}

/** Material id of each triangle ("(default)" for -1). */
function triangleIds(r: MaterialsForExport, o: ExportObject): string[] {
  return o.triangleMaterial.map((i) => (i < 0 ? '(default)' : r.materials[i]!.id));
}

const count = (ids: string[]) => ids.reduce<Record<string, number>>((c, id) => ((c[id] = (c[id] ?? 0) + 1), c), {});

/** Checks every object is a closed, consistently wound triangle mesh (each directed edge once, reverse present). */
function expectClosed(o: ExportObject) {
  const edges = new Set<string>();
  for (let t = 0; t < o.triangles.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const key = `${o.triangles[t + k]}>${o.triangles[t + ((k + 1) % 3)]}`;
      expect(edges.has(key)).toBe(false);
      edges.add(key);
    }
  }
  for (const e of edges) {
    const [a, b] = e.split('>');
    expect(edges.has(`${b}>${a}`)).toBe(true);
  }
}

describe('materialsForExport', () => {
  it('a box with six differently coloured faces: one object, 12 triangles, six materials', () => {
    const model = new Model();
    const colours: Record<string, string> = { '+x': 'red', '-x': 'blue', '+y': 'green', '-y': 'yellow:satin', '+z': 'white', '-z': 'black' };
    model.transact('Box', (m) => {
      box(m);
      for (const f of m.faces.values()) {
        const n = f.normal;
        const axis = Math.abs(n.x) > 0.5 ? 'x' : Math.abs(n.y) > 0.5 ? 'y' : 'z';
        const sign = n.x + n.y + n.z > 0 ? '+' : '-';
        f.material = colours[sign + axis]!;
      }
    });
    const r = materialsForExport(model);
    expect(r.objects).toHaveLength(1);
    const o = r.objects[0]!;
    expect(o.name).toBe('Model');
    expect(o.instanceId).toBeUndefined();
    expect(o.vertices.length).toBe(8 * 3); // welded corners
    expect(o.triangles.length).toBe(12 * 3);
    expectClosed(o);
    expect(signedVolume(o)).toBeCloseTo(1000, 6);
    expect(r.materials.map((m) => m.id).sort()).toEqual(['black', 'blue', 'green', 'red', 'white', 'yellow:satin']);
    expect(r.materials.map((m) => m.index)).toEqual([0, 1, 2, 3, 4, 5]);
    // Each face's two triangles carry its colour.
    const tris = triangles(o);
    const ids = triangleIds(r, o);
    tris.forEach(([a, b, c], i) => {
      const n = b.sub(a).cross(c.sub(a)).normalize();
      const axis = Math.abs(n.x) > 0.5 ? 'x' : Math.abs(n.y) > 0.5 ? 'y' : 'z';
      const sign = n.x + n.y + n.z > 0 ? '+' : '-';
      expect(ids[i]).toBe(colours[sign + axis]);
    });
    const satin = r.materials.find((m) => m.id === 'yellow:satin')!;
    expect(satin).toMatchObject({ name: 'Yellow (satin)', displayColor: '#FDD835FF', finish: 'satin' });
    expect(r.materials.find((m) => m.id === 'red')).toMatchObject({ name: 'Red', displayColor: '#D32F2FFF', finish: 'matte' });
  });

  it('unpainted faces are -1, or a Default material with defaultColor', () => {
    const model = new Model();
    model.transact('Box', (m) => {
      box(m);
      [...m.faces.values()].find((f) => f.normal.z > 0.99)!.material = 'red';
    });
    const plain = materialsForExport(model);
    expect(plain.materials.map((m) => m.id)).toEqual(['red']);
    expect(count(triangleIds(plain, plain.objects[0]!))).toEqual({ red: 2, '(default)': 10 });

    const withDefault = materialsForExport(model, { defaultColor: '#ffffff' });
    expect(withDefault.materials.map((m) => [m.id, m.name, m.displayColor])).toEqual([
      ['default', 'Default', '#FFFFFFFF'],
      ['red', 'Red', '#D32F2FFF'],
    ]);
    expect(withDefault.objects[0]!.triangleMaterial.every((i) => i >= 0)).toBe(true);
    expect(count(triangleIds(withDefault, withDefault.objects[0]!))).toEqual({ red: 2, default: 10 });
  });

  it('an empty model exports nothing; a fully painted one gets no Default entry', () => {
    expect(materialsForExport(new Model())).toEqual({ materials: [], objects: [] });
    const model = new Model();
    model.transact('Box', (m) => {
      box(m);
      for (const f of m.faces.values()) f.material = 'teal';
    });
    expect(materialsForExport(model, { defaultColor: '#ffffff' }).materials.map((m) => m.id)).toEqual(['teal']);
  });

  it("a painted group: the instance colour fills unpainted faces, a face's own wins", () => {
    const model = new Model();
    const inst = boxGroup(model, 5, 0, 0, 10, 10, 10, 'red');
    model.transact('Paint top', (_m, mdl) => {
      const mesh = mdl.definitions.get(inst.definition)!.mesh;
      [...mesh.faces.values()].find((f) => f.normal.z > 0.99)!.material = 'blue:satin';
    });
    const r = materialsForExport(model);
    expect(r.objects).toHaveLength(1);
    const o = r.objects[0]!;
    expect(o.instanceId).toBe(inst.id);
    expect(o.name).toBe(model.definitions.get(inst.definition)!.name);
    expect(count(triangleIds(r, o))).toEqual({ red: 10, 'blue:satin': 2 });
    expect(r.materials.map((m) => m.name)).toEqual(['Red', 'Blue (satin)']); // palette order, matte before satin
    // World coordinates: the group sits at x = 5.
    const xs = o.vertices.filter((_, i) => i % 3 === 0);
    expect(Math.min(...xs)).toBeCloseTo(5, 9);
    expect(Math.max(...xs)).toBeCloseTo(15, 9);
    expect(signedVolume(o)).toBeCloseTo(1000, 6);
  });

  it("nested overrides: the inner group's colour beats the outer's; its faces' own colours beat both", () => {
    const model = new Model();
    // Inner: a cube group painted blue, with its top face red.
    const inner = boxGroup(model, 0, 0, 0, 10, 10, 10, 'blue');
    model.transact('Paint top', (_m, mdl) => {
      const mesh = mdl.definitions.get(inner.definition)!.mesh;
      [...mesh.faces.values()].find((f) => f.normal.z > 0.99)!.material = 'red';
    });
    // A loose cube next to it; then both go into an outer group painted green.
    model.transact('Second box', (m) => {
      drawPolyline(m, rect(20, 0, 30, 10), true);
      pushPull(m, [...m.faces.values()][0]!, -10);
    });
    const outer = groupAll(model, true);
    model.transact('Paint outer', () => (outer.material = 'green'));

    const r = materialsForExport(model);
    expect(r.objects).toHaveLength(1); // one top-level body, nested group included
    const o = r.objects[0]!;
    expect(o.instanceId).toBe(outer.id);
    const ids = triangleIds(r, o);
    const tris = triangles(o);
    const innerIds = ids.filter((_, i) => tris[i]!.every((p) => p.x < 15));
    const looseIds = ids.filter((_, i) => tris[i]!.every((p) => p.x > 15));
    expect(count(innerIds)).toEqual({ blue: 10, red: 2 });
    expect(count(looseIds)).toEqual({ green: 12 });
    expect(signedVolume(o)).toBeCloseTo(2000, 6);
  });

  it('a mirrored copy keeps outward winding and its colours', () => {
    const model = new Model();
    const inst = boxGroup(model, 5, 0, 0, 10, 20, 5, 'orange');
    const copy = model.transact('Mirror copy', (m, mdl) => copyInstance(mdl, m, inst, Transform.mirror(v(0, 0, 0), Vec3.X)));
    expect(copy.transform.isMirroring()).toBe(true);
    const r = materialsForExport(model);
    expect(r.objects).toHaveLength(2);
    for (const o of r.objects) {
      expect(signedVolume(o)).toBeCloseTo(1000, 6);
      expectClosed(o);
      expect(count(triangleIds(r, o))).toEqual({ orange: 12 });
    }
    const xs = r.objects[1]!.vertices.filter((_, i) => i % 3 === 0);
    expect(Math.max(...xs)).toBeCloseTo(-5, 9);
  });

  it('exports only chosen instances (and loose geometry on request)', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10, 'red');
    const b = boxGroup(model, 20, 0, 0, 10, 10, 10, 'blue');
    model.transact('Loose box', (m) => {
      drawPolyline(m, rect(40, 0, 50, 10), true);
      pushPull(m, [...m.faces.values()][0]!, -10);
    });
    expect(materialsForExport(model).objects).toHaveLength(3);
    const onlyB = materialsForExport(model, { instances: [b] });
    expect(onlyB.objects.map((o) => o.instanceId)).toEqual([b.id]);
    expect(onlyB.materials.map((m) => m.id)).toEqual(['blue']); // only what's exported
    const withLoose = materialsForExport(model, { instances: [a], includeLoose: true });
    expect(withLoose.objects.map((o) => o.instanceId ?? 'loose').sort()).toEqual([a.id, 'loose'].sort());
  });

  it('a group open for editing exports in the same place', () => {
    const model = new Model();
    const inst = boxGroup(model, 30, 0, 0, 10, 10, 10, 'red');
    const before = materialsForExport(model).objects[0]!.vertices;
    model.enter(inst.id);
    const during = materialsForExport(model);
    expect(during.objects[0]!.vertices).toHaveLength(before.length);
    during.objects[0]!.vertices.forEach((x, i) => expect(x).toBeCloseTo(before[i]!, 9));
    expect(count(triangleIds(during, during.objects[0]!))).toEqual({ red: 12 });
  });
});

describe('materialsForExport: boolean results keep their colours', () => {
  let api: ManifoldToplevel;
  beforeAll(async () => {
    api = await loadManifold();
  });

  function run(model: Model, op: BooleanOp, insts: Instance[]) {
    const res = model.transact(op, (m, mdl) => booleanInstances(api, mdl, m, op, insts), { scope: 'all' });
    expect(res.instance).not.toBeNull();
    const r = materialsForExport(model);
    expect(r.objects).toHaveLength(1);
    const o = r.objects[0]!;
    expectClosed(o);
    expect(signedVolume(o)).toBeCloseTo(res.volume, 3);
    return { r, o, tris: triangles(o), ids: triangleIds(r, o) };
  }

  const centroid = ([a, b, c]: [Vec3, Vec3, Vec3]) => a.add(b).add(c).scale(1 / 3);

  it('subtracting an unpainted box from a red box: every result face is red', () => {
    const model = new Model();
    const target = boxGroup(model, 0, 0, 0, 20, 20, 10, 'red');
    const cutter = boxGroup(model, 5, 5, 5, 10, 10, 15);
    const { ids } = run(model, 'subtract', [target, cutter]);
    expect(new Set(ids)).toEqual(new Set(['red']));
  });

  it('subtracting a blue box from a red box: the cut walls are blue, the rest red', () => {
    const model = new Model();
    const target = boxGroup(model, 0, 0, 0, 20, 20, 10, 'red');
    const cutter = boxGroup(model, 5, 5, 5, 10, 10, 15, 'blue');
    const { tris, ids } = run(model, 'subtract', [target, cutter]);
    const e = 1e-6;
    tris.forEach((t, i) => {
      const c = centroid(t);
      const inPocket = c.x > 5 - e && c.x < 15 + e && c.y > 5 - e && c.y < 15 + e && c.z > 5 - e && c.z < 10 - e;
      expect(ids[i], `triangle at ${c.x.toFixed(2)},${c.y.toFixed(2)},${c.z.toFixed(2)}`).toBe(inPocket ? 'blue' : 'red');
    });
    expect(ids).toContain('blue');
  });

  it('union of a red and a blue box keeps each side its colour', () => {
    const model = new Model();
    const a = boxGroup(model, 0, 0, 0, 10, 10, 10, 'red');
    const b = boxGroup(model, 5, 2, 2, 10, 6, 4, 'blue'); // pokes out of a's +x face
    const { tris, ids } = run(model, 'union', [a, b]);
    tris.forEach((t, i) => {
      const c = centroid(t);
      expect(ids[i], `triangle at ${c.x.toFixed(2)},${c.y.toFixed(2)},${c.z.toFixed(2)}`).toBe(c.x > 10 + 1e-6 ? 'blue' : 'red');
    });
    expect(ids).toContain('blue');
  });
});
