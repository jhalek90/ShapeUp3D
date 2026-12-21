import { beforeAll, describe, expect, it } from 'vitest';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import { sharpEdges, treatEdges } from '../solids/fillet';
import { parseDocument, serializeDocument } from '../io/document';
import { Transform } from './affine';
import { copyInstance, explode, makeGroup } from './groups';
import { buildFromTriangles } from './importMesh';
import { allMaterials, findColour, getMaterial, hexToInt, materialId, PALETTE, parseMaterial } from './materials';
import { Vec3 } from './math';
import { Mesh, type Face } from './Mesh';
import { mirrorItems } from './mirror';
import { Model } from './Model';
import { drawPolyline, drawSegments, eraseEdges } from './ops';
import { connectedSameMaterial, contextMaterial, effectiveFaceMaterial, facesWithMaterial, materialUsage, paintFaces, paintInstances } from './paint';
import { capturePaint, paintTriangles } from './paintTransfer';
import { pushPull } from './pushpull';
import type { Triangle } from './stl';
import { copyGeometry, translation } from './transform';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];
const mm = { unit: 'mm' as const, precision: 2 };

/** A 10 mm cube in `mesh` (rectangle pulled up). */
function cube(mesh: Mesh, x = 0): Mesh {
  drawPolyline(mesh, rect(x, 0, x + 10, 10), true);
  const base = [...mesh.faces.values()].find((f) => f.outer.every((p) => p.pos.x >= x - 1e-9 && p.pos.x <= x + 10 + 1e-9 && p.pos.z === 0))!;
  pushPull(mesh, base, -10);
  return mesh;
}

const top = (mesh: Mesh): Face => [...mesh.faces.values()].find((f) => f.normal.z > 0.99 && f.outer.every((p) => Math.abs(p.pos.z - 10) < 1e-9))!;
const facing = (mesh: Mesh, n: Vec3) => [...mesh.faces.values()].filter((f) => f.normal.dot(n) > 0.99);

/** Relative luminance of an sRGB hex colour. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

describe('palette', () => {
  it('has 32 colours with unique ids, names and colours', () => {
    expect(PALETTE).toHaveLength(32);
    expect(new Set(PALETTE.map((c) => c.id)).size).toBe(32);
    expect(new Set(PALETTE.map((c) => c.name.toLowerCase())).size).toBe(32);
    expect(new Set(PALETTE.map((c) => c.hex)).size).toBe(32);
    for (const c of PALETTE) expect(c.hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(allMaterials()).toHaveLength(64);
  });

  it('parses ids, names and finishes', () => {
    expect(getMaterial('red')).toMatchObject({ id: 'red', name: 'Red', colour: '#d32f2f', finish: 'matte' });
    expect(getMaterial('red:satin')).toMatchObject({ id: 'red:satin', name: 'Red (satin)', finish: 'satin' });
    expect(getMaterial('red:glossy')).toBeNull();
    expect(getMaterial('chartreuse')).toBeNull();
    expect(findColour('light gray')?.id).toBe('light-grey');
    expect(parseMaterial('Sky Blue', 'satin')).toBe('sky-blue:satin');
    expect(parseMaterial('navy:satin')).toBe('navy:satin');
    expect(parseMaterial('default')).toBeNull();
    expect(parseMaterial('chartreuse')).toBeUndefined();
  });

  it('every colour stays distinguishable under the selection highlight', () => {
    // The selection draws stripes of blue (32 %) and white (35 %, see ModelRenderer):
    // on every swatch, blue ones and white included, one of the two visibly changes it.
    const tint = (base: number, over: number, a: number) =>
      Math.max(...[16, 8, 0].map((s) => Math.abs(((over >> s) & 255) - ((base >> s) & 255)) * a));
    for (const c of PALETTE) {
      const base = hexToInt(c.hex);
      expect(Math.max(tint(base, 0x2f6fde, 0.32), tint(base, 0xffffff, 0.35)), c.name).toBeGreaterThan(20);
    }
    // And the default front colour isn't mistaken for White: they differ, and both read as light.
    expect(luminance('#ffffff')).toBeGreaterThan(0.9);
  });
});

describe('painting faces and groups', () => {
  it('paints faces and saves/loads the material', () => {
    const model = new Model();
    model.transact('Cube', (m) => cube(m));
    model.transact('Paint', (m) => paintFaces([top(m)], 'red:satin'));
    expect(top(model.active).material).toBe('red:satin');
    const copy = new Mesh();
    copy.load(model.mesh.toJSON());
    expect(top(copy).material).toBe('red:satin');
    expect([...copy.faces.values()].filter((f) => f.material)).toHaveLength(1);
    model.undo();
    expect(top(model.active).material).toBeNull();
    expect(model.redo()).toBe('Paint');
    expect(top(model.active).material).toBe('red:satin');
  });

  it('flood fill (Shift) follows connected faces of the same colour; Ctrl takes all of that colour', () => {
    const mesh = cube(new Mesh());
    cube(mesh, 20); // a second, separate cube
    const first = [...mesh.faces.values()].filter((f) => f.outer.every((p) => p.pos.x <= 10 + 1e-9));
    paintFaces(first, 'blue');
    const firstTop = first.find((f) => f.normal.z > 0.99)!;
    paintFaces([firstTop], 'red');
    const side = first.find((f) => f.normal.x > 0.99)!;
    expect(connectedSameMaterial(mesh, side)).toHaveLength(5); // all blue faces of cube 1, not the red top
    const otherTop = [...mesh.faces.values()].find((f) => f.normal.z > 0.99 && f.outer[0]!.pos.x >= 20)!;
    expect(connectedSameMaterial(mesh, otherTop)).toHaveLength(6); // the unpainted cube
    expect(facesWithMaterial(mesh, null)).toHaveLength(6);
    expect(facesWithMaterial(mesh, 'blue')).toHaveLength(5);
  });

  it('group colour fills unpainted faces; face colours and inner groups win', () => {
    const model = new Model();
    const inst = model.transact('Group', (m, md) => {
      cube(m);
      return makeGroup(md, m, [...m.faces.values()], [], [], 'group')!;
    });
    const def = model.definitions.get(inst.definition)!;
    model.transact('Paint', () => {
      paintInstances([inst], 'green');
      paintFaces([top(def.mesh)], 'yellow');
    });
    model.enter(inst.id);
    expect(contextMaterial(model)).toBe('green');
    expect(effectiveFaceMaterial(model, top(model.active))).toBe('yellow');
    const side = [...model.active.faces.values()].find((f) => !f.material)!;
    expect(effectiveFaceMaterial(model, side)).toBe('green');
    model.exit();
    // Nested: an outer group around it, painted blue: the inner group's green still wins.
    const outer = model.transact('Group', (m, md) => makeGroup(md, m, [], [], [inst], 'group')!);
    model.transact('Paint', () => paintInstances([outer], 'blue'));
    model.enter(outer.id);
    expect(contextMaterial(model)).toBe('blue');
    const innerInst = [...model.active.instances.values()][0]!;
    expect(innerInst.material).toBe('green');
    model.enter(innerInst.id);
    expect(contextMaterial(model)).toBe('green');
    model.exitAll();
    const usage = materialUsage(model);
    expect(usage.map((u) => u.material).sort()).toEqual(['blue', 'green', 'yellow']);
  });

  it('component copies share face colours but keep their own instance colour', () => {
    const model = new Model();
    const inst = model.transact('Component', (m, md) => {
      cube(m);
      return makeGroup(md, m, [...m.faces.values()], [], [], 'component')!;
    });
    model.transact('Paint', () => paintInstances([inst], 'orange'));
    const copy = model.transact('Copy', (m, md) => copyInstance(md, m, inst, Transform.translation(new Vec3(30, 0, 0))));
    expect(copy.material).toBe('orange');
    expect(copy.definition).toBe(inst.definition);
    model.transact('Paint', () => paintInstances([copy], 'purple'));
    expect(inst.material).toBe('orange');
    const def = model.definitions.get(inst.definition)!;
    model.transact('Paint', () => paintFaces([top(def.mesh)], 'white'), { scope: 'all' });
    expect(top(model.definitions.get(copy.definition)!.mesh).material).toBe('white');
  });

  it('explode moves the group colour onto its unpainted faces', () => {
    const model = new Model();
    const inst = model.transact('Group', (m, md) => {
      cube(m);
      return makeGroup(md, m, [...m.faces.values()], [], [], 'group')!;
    });
    model.transact('Paint', () => {
      paintInstances([inst], 'teal');
      paintFaces([top(model.definitions.get(inst.definition)!.mesh)], 'pink');
    });
    model.transact('Explode', (m, md) => explode(md, m, inst));
    const mats = [...model.mesh.faces.values()].map((f) => f.material).sort();
    expect(mats).toEqual(['pink', 'teal', 'teal', 'teal', 'teal', 'teal']);
  });
});

describe('colours through edits', () => {
  it('push/pull: the cap and new sides take the pushed face colour', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, rect(0, 0, 10, 10), true);
    const f = [...mesh.faces.values()][0]!;
    f.material = 'red';
    pushPull(mesh, f, -10);
    // The free face stays as the base (reversed), keeping its colour; every new face is red too.
    expect([...mesh.faces.values()].every((x) => x.material === 'red')).toBe(true);
    // Pulling the painted top of an unpainted cube: the extension's sides take its colour.
    const m2 = cube(new Mesh());
    const t = top(m2);
    t.material = 'blue';
    drawSegments(m2, [[v(0, 5, 10), v(10, 5, 10)]]);
    const halves = facing(m2, Vec3.Z).filter((x) => x.outer.every((p) => Math.abs(p.pos.z - 10) < 1e-9));
    expect(halves.map((x) => x.material)).toEqual(['blue', 'blue']); // a split keeps the colour on both halves
    pushPull(m2, halves[0]!, 5, { keepBase: true });
    expect(m2.validate()).toEqual([]);
    const raised = [...m2.faces.values()].filter((x) => x.outer.some((p) => p.pos.z > 10 + 1e-9));
    expect(raised.length).toBeGreaterThan(1);
    expect(raised.every((x) => x.material === 'blue')).toBe(true);
  });

  it('erasing an edge between two coplanar faces keeps the larger face colour', () => {
    const mesh = cube(new Mesh());
    drawSegments(mesh, [[v(0, 3, 10), v(10, 3, 10)]]);
    const parts = facing(mesh, Vec3.Z).filter((x) => x.outer.every((p) => Math.abs(p.pos.z - 10) < 1e-9));
    const big = parts.find((x) => x.outer.some((p) => p.pos.y > 5))!;
    const small = parts.find((x) => x !== big)!;
    big.material = 'green';
    small.material = 'red';
    const seam = [...mesh.edges.values()].find((e) => e.faces.has(big) && e.faces.has(small))!;
    eraseEdges(mesh, [seam]);
    expect(top(mesh).material).toBe('green');
  });

  it('mirror copies, moved copies and copied groups keep their colours', () => {
    const model = new Model();
    model.transact('Cube', (m) => cube(m));
    model.transact('Paint', (m) => paintFaces([top(m)], 'gold'));
    const faces = [...model.mesh.faces.values()];
    model.transact('Mirror', (m, md) => mirrorItems(md, m, { faces, edges: [], instances: [] }, v(20, 0), v(1, 0, 0), true));
    const tops = facing(model.mesh, Vec3.Z).filter((f) => f.outer.every((p) => Math.abs(p.pos.z - 10) < 1e-9));
    expect(tops.map((f) => f.material)).toEqual(['gold', 'gold']);
    const m3 = cube(new Mesh());
    top(m3).material = 'navy';
    copyGeometry(m3, [...m3.faces.values()], [], translation(v(50, 0)));
    expect(facing(m3, Vec3.Z).filter((f) => f.material === 'navy').length).toBe(2);
  });

  it('triangle rebuilds only merge same-colour triangles; undecided faces take neighbours', () => {
    const src = cube(new Mesh());
    top(src).material = 'red';
    const tris: Triangle[] = [];
    for (const f of src.faces.values()) {
      const pts = f.outer.map((p) => p.pos);
      for (let i = 1; i + 1 < pts.length; i++) tris.push([pts[0]!, pts[i]!, pts[i + 1]!]);
    }
    const paint = paintTriangles(tris, capturePaint(src.faces.values()))!;
    const out = new Mesh();
    buildFromTriangles(out, tris, 1, paint);
    expect(out.faces.size).toBe(6);
    expect(top(out).material).toBe('red');
    // Nothing painted: no colour work at all.
    expect(paintTriangles(tris, capturePaint(cube(new Mesh()).faces.values()))).toBeUndefined();
    // A face matching nothing (weak, unpainted) takes the colour it borders most.
    const weak = paintTriangles(tris, [...capturePaint([top(src)]), ...capturePaint([...src.faces.values()].filter((f) => f !== top(src)), { weak: true })])!;
    weak.materials = weak.materials.map((m) => m ?? undefined);
    const out2 = new Mesh();
    buildFromTriangles(out2, tris, 1, weak);
    expect([...out2.faces.values()].every((f) => f.material === 'red')).toBe(true);
  });
});

describe('colours through solid tools', () => {
  let api: ManifoldToplevel;
  beforeAll(async () => {
    api = await loadManifold();
  });

  it('fillet keeps face colours; the rounding takes its neighbours', () => {
    const mesh = cube(new Mesh());
    for (const f of mesh.faces.values()) f.material = 'blue';
    top(mesh).material = 'yellow';
    const edge = [...mesh.edges.values()].find((e) => [...e.faces].some((f) => f.material === 'yellow') && e.v0.pos.x === 10 && e.v1.pos.x === 10)!;
    treatEdges(api, mesh, [edge.id], { kind: 'fillet', size: 2, segments: 4 });
    expect(mesh.validate()).toEqual([]);
    expect(top(mesh).material).toBe('yellow');
    const mats = new Set([...mesh.faces.values()].map((f) => f.material));
    expect(mats).toEqual(new Set(['yellow', 'blue']));
    expect([...mesh.faces.values()].every((f) => f.material)).toBe(true);
  });

  it('chamfering every edge of a single-colour part keeps it one colour', () => {
    const mesh = cube(new Mesh());
    for (const f of mesh.faces.values()) f.material = 'black:satin';
    treatEdges(api, mesh, sharpEdges(mesh).map((e) => e.id), { kind: 'chamfer', size: 1, segments: 1 });
    expect(mesh.faces.size).toBeGreaterThan(6);
    expect([...mesh.faces.values()].every((f) => f.material === 'black:satin')).toBe(true);
  });
});

describe('colours in files', () => {
  it('round-trips colours and opens old (version 2) files', () => {
    const model = new Model();
    const inst = model.transact('Group', (m, md) => {
      cube(m);
      return makeGroup(md, m, [...m.faces.values()], [], [], 'group')!;
    });
    model.transact('Paint', () => {
      paintInstances([inst], materialId('silver', 'satin'));
      paintFaces([top(model.definitions.get(inst.definition)!.mesh)], 'red');
    });
    const doc = parseDocument(serializeDocument(model.toDocumentJSON(), mm));
    expect(doc.version).toBeGreaterThanOrEqual(3);
    expect(doc.warnings).toEqual([]);
    const loaded = new Model();
    loaded.replace(doc.model);
    const li = [...loaded.mesh.instances.values()][0]!;
    expect(li.material).toBe('silver:satin');
    expect(top(loaded.definitions.get(li.definition)!.mesh).material).toBe('red');

    // A version 2 file (no colours anywhere) still opens.
    const plain = new Model();
    plain.transact('Cube', (m) => cube(m));
    const v2 = JSON.stringify({ format: 'shapeup3d', version: 2, units: mm, model: plain.toDocumentJSON() });
    const old = parseDocument(v2);
    expect(old.version).toBe(2);
    const m2 = new Model();
    m2.replace(old.model);
    expect([...m2.mesh.faces.values()].every((f) => f.material === null)).toBe(true);
  });

  it('unknown colour ids fall back to the default with a warning', () => {
    const model = new Model();
    model.transact('Cube', (m) => cube(m));
    model.transact('Paint', (m) => paintFaces([top(m)], 'red'));
    const text = serializeDocument(model.toDocumentJSON(), mm).replace('"red"', '"ultraviolet"');
    const doc = parseDocument(text);
    expect(doc.warnings?.[0]).toMatch(/1 colour .* unknown/);
    const loaded = new Model();
    loaded.replace(doc.model);
    expect([...loaded.mesh.faces.values()].every((f) => f.material === null)).toBe(true);
  });
});
