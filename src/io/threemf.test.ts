import { beforeAll, describe, expect, it } from 'vitest';
import { Transform } from '../core/affine';
import { copyInstance, makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import { Model } from '../core/Model';
import { drawPolyline, insertSegment, updateFaces } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import type { MaterialsForExport } from './materialsForExport';
import {
  DEFAULT_EXPORT_COLOR,
  flatten3MF,
  import3MF,
  materialForProperty,
  modelExportData,
  parse3MFModel,
  read3MF,
  write3MF,
  write3MFModel,
  type FlatPart,
  type Parsed3MF,
} from './threemf';
import { crc32, readZip, writeZip } from './zip';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

function box(m: Mesh, w = 10, d = 10, h = 10) {
  drawPolyline(m, rect(0, 0, w, d), true);
  pushPull(m, [...m.faces.values()][0]!, -h);
}

function groupAll(model: Model, withInstances = false): Instance {
  return model.transact('Make Group', (m, mdl) =>
    makeGroup(mdl, m, [...m.faces.values()], [...m.edges.values()], withInstances ? [...m.instances.values()] : [], 'group'),
  )!;
}

function boxGroup(model: Model, x: number, y: number, z: number, w: number, d: number, h: number, material?: string): Instance {
  model.transact('Box', (m) => box(m, w, d, h));
  const inst = groupAll(model);
  model.transact('Place', () => {
    inst.transform = Transform.translation(v(x, y, z)).multiply(inst.transform);
    if (material) inst.material = material;
  });
  return inst;
}

function rename(model: Model, inst: Instance, name: string) {
  model.transact('Rename', (_m, mdl) => (mdl.definitions.get(inst.definition)!.name = name), { scope: 'all' });
}

/** Every structural rule a slicer relies on: indices in range, no degenerate triangles, closed and consistently wound. */
function expectValidPart(p: FlatPart, properties: Parsed3MF['properties']) {
  const n = p.vertices.length / 3;
  expect(p.vertices.every(Number.isFinite)).toBe(true);
  expect(p.props).toHaveLength(p.triangles.length / 3);
  const at = (i: number) => v(p.vertices[3 * i]!, p.vertices[3 * i + 1]!, p.vertices[3 * i + 2]!);
  const edges = new Set<string>();
  for (let t = 0; t < p.triangles.length; t += 3) {
    const [a, b, c] = [p.triangles[t]!, p.triangles[t + 1]!, p.triangles[t + 2]!];
    for (const i of [a, b, c]) {
      expect(Number.isInteger(i)).toBe(true);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(n);
    }
    expect(new Set([a, b, c]).size, `triangle ${t / 3} repeats a vertex`).toBe(3);
    expect(at(b).sub(at(a)).cross(at(c).sub(at(a))).length(), `triangle ${t / 3} has no area`).toBeGreaterThan(1e-9);
    for (const [x, y] of [[a, b], [b, c], [c, a]] as const) {
      const key = `${x}>${y}`;
      expect(edges.has(key), `edge ${key} used twice the same way`).toBe(false);
      edges.add(key);
    }
    const prop = p.props[t / 3];
    if (prop) expect(properties.has(prop), `property ${prop} exists`).toBe(true);
  }
  for (const e of edges) {
    const [a, b] = e.split('>');
    expect(edges.has(`${b}>${a}`), `edge ${e} has no partner (open or T-junction)`).toBe(true);
  }
}

function volume(p: FlatPart): number {
  let s = 0;
  const at = (i: number) => v(p.vertices[3 * i]!, p.vertices[3 * i + 1]!, p.vertices[3 * i + 2]!);
  for (let t = 0; t < p.triangles.length; t += 3) s += at(p.triangles[t]!).dot(at(p.triangles[t + 1]!).cross(at(p.triangles[t + 2]!))) / 6;
  return s;
}

/** The colours each exported object's triangles carry, as material ids (null = default). */
function exportedIds(data: MaterialsForExport): (string | null)[][] {
  return data.objects.map((o) => o.triangleMaterial.map((i) => (i < 0 || data.materials[i]!.id === 'default' ? null : data.materials[i]!.id)));
}

/** A painted scene: a six-colour box (loose), a blue group with a red-topped nested group, and a mirrored copy. */
function scene(): Model {
  const model = new Model();
  const colours: Record<string, string> = { '+x': 'red', '-x': 'blue', '+y': 'green', '-y': 'yellow:satin', '+z': 'white', '-z': 'black' };
  const outer = boxGroup(model, 20, 0, 0, 10, 10, 10, 'blue');
  rename(model, outer, 'Outer');
  const inner = boxGroup(model, 40, 0, 0, 5, 5, 5);
  rename(model, inner, 'Inner & <top>');
  model.transact('Paint top', (_m, mdl) => {
    for (const f of mdl.definitions.get(inner.definition)!.mesh.faces.values()) if (f.normal.z > 0.99) f.material = 'red';
  }, { scope: 'all' });
  const both = groupAll(model, true); // Outer + Inner into one body
  rename(model, both, 'Body');
  const copy = model.transact('Copy', (m, mdl) => copyInstance(mdl, m, both, Transform.mirror(v(0, -5, 0), v(0, 1, 0))));
  rename(model, copy, 'Mirror');
  model.transact('Box', (m) => {
    box(m);
    for (const f of m.faces.values()) {
      if (f.material !== undefined && f.material !== null) continue;
      const n = f.normal;
      const axis = Math.abs(n.x) > 0.5 ? 'x' : Math.abs(n.y) > 0.5 ? 'y' : 'z';
      f.material = colours[(n.x + n.y + n.z > 0 ? '+' : '-') + axis]!;
    }
  });
  return model;
}

describe('zip', () => {
  it('crc32 matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('round-trips stored and deflated entries', async () => {
    const big = new TextEncoder().encode('<vertex x="1" y="2" z="3"/>\n'.repeat(500));
    const small = new Uint8Array([1, 2, 3]);
    for (const deflate of [false, true]) {
      const bytes = await writeZip([{ name: 'a/big.txt', data: big }, { name: 'small.bin', data: small }], { deflate });
      if (deflate) expect(bytes.length).toBeLessThan(big.length / 5);
      const back = await readZip(bytes);
      expect(back.map((e) => e.name)).toEqual(['a/big.txt', 'small.bin']);
      expect(back[0]!.data).toEqual(big);
      expect(back[1]!.data).toEqual(small);
    }
  });

  it('refuses something that is not a zip', async () => {
    await expect(readZip(new TextEncoder().encode('solid cube\nendsolid'))).rejects.toThrow(/not a zip/);
  });
});

describe('3MF export', () => {
  let api: ManifoldToplevel;
  beforeAll(async () => {
    api = await loadManifold();
  });

  it('writes an OPC package with content types, the root relationship and the model part', async () => {
    const bytes = await write3MF(modelExportData(scene()), { title: 'Scene' });
    const entries = await readZip(bytes);
    expect(entries.map((e) => e.name)).toEqual(['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']);
    const text = (name: string) => new TextDecoder().decode(entries.find((e) => e.name === name)!.data);
    expect(text('[Content_Types].xml')).toContain('Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"');
    expect(text('[Content_Types].xml')).toContain('Extension="rels"');
    expect(text('_rels/.rels')).toContain('Target="/3D/3dmodel.model"');
    expect(text('_rels/.rels')).toContain('Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"');
    const xml = text('3D/3dmodel.model');
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<model unit="millimeter"/);
    expect(xml).toContain('xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"');
    expect(xml).toContain('<metadata name="Title">Scene</metadata>');
  });

  it('one named object per group, nested groups as parts of a components object, colours as base materials', () => {
    const data = modelExportData(scene());
    const parsed = parse3MFModel(write3MFModel(data));
    expect(parsed.unit).toBe('millimeter');
    // Materials: default first, then palette order; satin is in the name.
    const names = [...parsed.properties.values()].map((p) => p.name);
    expect(names[0]).toBe('Default');
    expect(names).toEqual(expect.arrayContaining(['Red', 'Blue', 'Yellow (satin)', 'Black', 'White', 'Green']));
    expect(parsed.properties.get('1:0')!.color).toBe(`${DEFAULT_EXPORT_COLOR.toUpperCase()}FF`);
    // Build: the loose box, Body (components: Outer + nested Inner), then its mirrored copy.
    const bodies = flatten3MF(parsed);
    expect(bodies.map((b) => b.name)).toEqual(['Model', 'Body', 'Mirror']);
    expect(bodies[0]!.parts).toHaveLength(1);
    expect(bodies[1]!.parts.map((p) => p.name)).toEqual(['Outer', 'Inner & <top>']);
    for (const id of parsed.build.map((b) => b.objectId)) expect(parsed.objects.has(id)).toBe(true);
  });

  it('every part is a valid closed mesh that Manifold accepts, with outward volume (mirrored copy too)', () => {
    const parsed = parse3MFModel(write3MFModel(modelExportData(scene())));
    const parts = flatten3MF(parsed).flatMap((b) => b.parts);
    expect(parts).toHaveLength(5);
    for (const p of parts) {
      expectValidPart(p, parsed.properties);
      expect(volume(p)).toBeGreaterThan(0);
      const m = new api.Manifold(new api.Mesh64({ numProp: 3, vertProperties: new Float64Array(p.vertices), triVerts: new Uint32Array(p.triangles) }));
      expect(m.volume()).toBeCloseTo(volume(p), 3);
      m.delete();
    }
    expect(parts.map((p) => Math.round(volume(p)))).toEqual([1000, 1000, 125, 1000, 125]);
  });

  it.each(['colorgroup', 'basematerials'] as const)('round-trips colours (%s): what we parse back is what was exported, triangle by triangle', (colours) => {
    const data = modelExportData(scene());
    const xml = write3MFModel(data, { colours });
    const parsed = parse3MFModel(xml);
    const back = flatten3MF(parsed)
      .flatMap((b) => b.parts)
      .map((p) => p.props.map((k) => (k ? materialForProperty(parsed.properties.get(k)!) : null)));
    expect(back).toEqual(exportedIds(data));
    // Triangles point at the colour group (id 2) by default, else at the named base materials (id 1).
    const pid = colours === 'colorgroup' ? '2' : '1';
    expect(flatten3MF(parsed).flatMap((b) => b.parts).flatMap((p) => p.props).every((k) => k?.startsWith(`${pid}:`))).toBe(true);
    if (colours === 'colorgroup') {
      expect(xml).toContain('xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"');
      expect(xml).toContain('<m:colorgroup id="2">');
      // Satin survives through the parallel named group.
      expect(parsed.properties.get(`2:${data.materials.findIndex((m) => m.id === 'yellow:satin')}`)!.name).toBe('Yellow (satin)');
    } else {
      expect(xml).not.toContain('colorgroup');
    }
    // The nested group's top is red; its other faces are unpainted (Outer's blue is Outer's only).
    const inner = back[2]!;
    expect(inner.filter((c) => c === 'red')).toHaveLength(2);
    expect(inner.filter((c) => c === null)).toHaveLength(10);
    expect(back[1]!.every((c) => c === 'blue')).toBe(true);
    // Only triangles that differ from their object's main colour carry pid/p1.
    const innerObject = xml.split('<object').find((s) => s.includes('name="Inner &amp; &lt;top&gt;"'))!;
    expect(innerObject.match(/ p1="/g)).toHaveLength(2);
  });

  it('a model without colours gets no materials at all', () => {
    const model = new Model();
    boxGroup(model, 0, 0, 0, 10, 10, 10);
    const xml = write3MFModel(modelExportData(model));
    expect(xml).not.toContain('basematerials');
    expect(xml).not.toContain('pid=');
    const parsed = parse3MFModel(xml);
    expectValidPart(flatten3MF(parsed)[0]!.parts[0]!, parsed.properties);
  });

  it('leaves out skipped (hidden) instances and exports only the chosen bodies', () => {
    const model = scene();
    const [body, mirror] = [...model.mesh.instances.values()];
    const hidden = modelExportData(model, { skipInstance: (i) => i === mirror });
    expect(flatten3MF(parse3MFModel(write3MFModel(hidden))).map((b) => b.name)).toEqual(['Model', 'Body']);
    const only = modelExportData(model, { instances: [body!] });
    expect(flatten3MF(parse3MFModel(write3MFModel(only))).map((b) => b.name)).toEqual(['Body']);
    const looseFaces = new Set([...model.mesh.faces.values()].slice(0, 2).map((f) => f.id));
    const some = modelExportData(model, { instances: [], includeLoose: true, faceIds: looseFaces });
    expect(some.objects).toHaveLength(1);
    expect(some.objects[0]!.triangles.length).toBe(2 * 2 * 3);
  });

  it('a face with a vertex in the middle of an edge (split side) stays watertight', () => {
    const model = new Model();
    model.transact('Box', (m) => {
      box(m);
      // Split the front face: (5,0,0) and (5,0,10) become vertices on the bottom and top edges.
      updateFaces(m, insertSegment(m, v(5, 0, 0), v(5, 0, 10)));
      [...m.faces.values()].find((f) => f.normal.z < -0.99)!.material = 'red';
    });
    expect(model.mesh.faces.size).toBe(7);
    const parsed = parse3MFModel(write3MFModel(modelExportData(model)));
    const part = flatten3MF(parsed)[0]!.parts[0]!;
    expectValidPart(part, parsed.properties);
    expect(volume(part)).toBeCloseTo(1000, 6);
  });

  it('writes plain, short numbers (no exponents, no -0)', () => {
    const model = new Model();
    boxGroup(model, -1e-9, 0.1 + 0.2, 0, 10, 10, 10);
    const xml = write3MFModel(modelExportData(model));
    expect(xml).not.toMatch(/[eE][+-]?\d/);
    expect(xml).not.toContain('"-0"');
    expect(xml).toContain('y="0.3"');
  });
});

describe('3MF import', () => {
  it('reads our own file back as groups with the same colours', async () => {
    const source = scene();
    const bytes = await write3MF(modelExportData(source));
    const parsed = await read3MF(bytes);
    const model = new Model();
    const res = model.transact('Import 3MF', (m, mdl) => import3MF(mdl, m, parsed));
    expect(res.instances).toHaveLength(3);
    expect(res.approximated).toBe(0);
    expect(res.skipped).toBe(0);
    // Same bodies, parts and per-triangle colours after a second export.
    const again = modelExportData(model);
    const first = modelExportData(source);
    expect(again.objects.map((o) => o.part)).toEqual(first.objects.map((o) => o.part));
    const colourCount = (d: MaterialsForExport) =>
      exportedIds(d).map((ids) => ids.reduce<Record<string, number>>((c, id) => ((c[id ?? '-'] = (c[id ?? '-'] ?? 0) + 1), c), {}));
    expect(colourCount(again)).toEqual(colourCount(first));
    for (const def of model.definitions.values()) expect(def.mesh.validate()).toEqual([]);
  });

  it('applies build and component transforms, file units, colour groups and mirrored placements', () => {
    const xml = `<?xml version="1.0"?>
<model unit="centimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
 <resources>
  <m:colorgroup id="5"><m:color color="#FF0000"/><m:color color="#00FF00FF"/></m:colorgroup>
  <object id="1" type="model" name="Tet" pid="5" pindex="0"><mesh>
   <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/></vertices>
   <triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3" pid="5" p1="1"/><triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/></triangles>
  </mesh></object>
  <object id="2" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 10 0 0"/></components></object>
 </resources>
 <build><item objectid="2" transform="-1 0 0 0 1 0 0 0 1 0 0 0"/></build>
</model>`;
    const parsed = parse3MFModel(xml);
    expect(parsed.scale).toBe(10);
    const [body] = flatten3MF(parsed);
    expect(body!.name).toBe('3MF 1');
    const part = body!.parts[0]!;
    expectValidPart(part, parsed.properties);
    // (x + 10) mirrored in x, in mm: x from -110 to -100; still outward after the mirror.
    expect(Math.min(...part.vertices.filter((_, i) => i % 3 === 0))).toBeCloseTo(-110);
    expect(Math.max(...part.vertices.filter((_, i) => i % 3 === 0))).toBeCloseTo(-100);
    expect(volume(part)).toBeCloseTo(1000 / 6, 6);
    expect(part.props).toEqual(['5:0', '5:1', '5:0', '5:0']);
    expect(materialForProperty(parsed.properties.get('5:0')!)).toBe('red');
    expect(materialForProperty(parsed.properties.get('5:1')!)).toBe('green');
  });
});
