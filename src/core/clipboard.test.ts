import { describe, expect, it } from 'vitest';
import { Transform } from './affine';
import {
  buildPayload,
  CLIPBOARD_HEADER,
  CLIPBOARD_LIMITS,
  eraseItems,
  nearestMaterial,
  parseClipboardText,
  pastePayload,
  PasteError,
  payloadAnchor,
  serializePayload,
  type ClipboardPayload,
} from './clipboard';
import { makeGroup } from './groups';
import { Vec3 } from './math';
import type { Instance, Mesh } from './Mesh';
import { LockedError, Model } from './Model';
import { drawPolyline } from './ops';
import { setHidden, setLocked } from './outliner';
import { pushPull } from './pushpull';
import { analyzeMesh, isWatertight } from './solid';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

/** A 10 mm cube at (x, y) in the active mesh. */
function cube(m: Mesh, x = 0, y = 0) {
  drawPolyline(m, rect(x, y, x + 10, y + 10), true);
  const base = [...m.faces.values()].find((f) => f.normal.z < -0.99 && f.outer.every((p) => p.pos.x >= x - 1e-9 && p.pos.x <= x + 10 + 1e-9))!;
  pushPull(m, base, -10);
}

function signedVolume(m: Mesh): number {
  let vol = 0;
  for (const f of m.faces.values()) {
    const pts = f.outer.map((p) => p.pos);
    for (let i = 1; i + 1 < pts.length; i++) vol += pts[0]!.dot(pts[i]!.cross(pts[i + 1]!)) / 6;
  }
  return vol;
}

const all = (m: Mesh) => ({ faces: [...m.faces.values()], edges: [...m.edges.values()], instances: [...m.instances.values()] });

function grouped(model: Model, kind: 'group' | 'component', x = 0): Instance {
  model.transact('Box', (m) => cube(m, x));
  return model.transact('Group', (m, mdl) => {
    const loose = { faces: [...m.faces.values()], edges: [...m.edges.values()] };
    return makeGroup(mdl, m, loose.faces, loose.edges, [], kind)!;
  });
}

/** Round-trips through the text form, as a paste from the system clipboard does. */
function viaText(p: ClipboardPayload): ClipboardPayload {
  const r = parseClipboardText(serializePayload(p));
  if (!r || !r.ok) throw new Error(r ? r.error : 'not ours');
  return r.payload;
}

function paste(model: Model, p: ClipboardPayload, t = Transform.IDENTITY, unique = false) {
  return model.transact('Paste', (m, mdl) => pastePayload(mdl, m, p, t, { source: mdl.documentId, unique }), { scope: 'all' });
}

describe('clipboard: copy and paste', () => {
  it('copies loose geometry with colours and soft edges, and pastes it offset as a clean solid', () => {
    const model = new Model();
    model.transact('Box', (m) => cube(m));
    const m = model.active;
    const top = [...m.faces.values()].find((f) => f.normal.z > 0.99)!;
    const side = [...m.edges.values()].find((e) => Math.abs(e.v0.pos.z - e.v1.pos.z) > 1)!;
    model.transact('Paint', () => {
      top.material = 'red:satin';
      side.soft = true;
      side.smooth = true;
    });
    const p = viaText(buildPayload(model, all(m), model.documentId)!);
    expect(p.materials['red:satin']).toBe('#d32f2f');
    const r = paste(model, p, Transform.translation(v(30, 0, 0)));
    expect(r.faceIds.length).toBe(6);
    expect(m.faces.size).toBe(12);
    expect(m.validate()).toEqual([]);
    const pastedTop = r.faceIds.map((id) => m.faces.get(id)!).find((f) => f.normal.z > 0.99)!;
    expect(pastedTop.material).toBe('red:satin');
    expect(pastedTop.outer.every((p) => p.pos.x >= 30 - 1e-9)).toBe(true);
    const softCopies = [...m.edges.values()].filter((e) => e.soft && e.smooth);
    expect(softCopies.length).toBe(2);
    // Both cubes are separate closed bodies with outward faces (2 × 1000 mm³).
    expect(isWatertight(analyzeMesh(m))).toBe(true);
    expect(signedVolume(m)).toBeCloseTo(2000, 6);
  });

  it('paste in place puts geometry back at exactly the same coordinates', () => {
    const model = new Model();
    model.transact('Box', (m) => cube(m, 5, 7));
    const p = viaText(buildPayload(model, all(model.active), model.documentId)!);
    expect(payloadAnchor(p).toArray()).toEqual([5, 7, 0]);
    const other = new Model();
    other.transact('Box', (m) => cube(m, 100, 0));
    const r = paste(other, p);
    const pts = r.faceIds.flatMap((id) => other.active.faces.get(id)!.outer.map((q) => q.pos));
    expect(Math.min(...pts.map((q) => q.x))).toBe(5);
    expect(Math.max(...pts.map((q) => q.y))).toBe(17);
    expect(Math.max(...pts.map((q) => q.z))).toBe(10);
  });

  it('a group copy is deep: editing the pasted group leaves the original alone', () => {
    const model = new Model();
    const g = grouped(model, 'group');
    const p = buildPayload(model, { faces: [], edges: [], instances: [g] }, model.documentId)!;
    const r = paste(model, p, Transform.translation(v(20, 0, 0)));
    const copy = model.active.instances.get(r.instanceIds[0]!)!;
    expect(copy.definition).not.toBe(g.definition);
    expect(copy.transform.apply(v(0, 0, 0)).x).toBeCloseTo(20, 9);
    // Nested groups are copied too.
    const outer = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [model.active.instances.get(g.id)!], 'group')!);
    const p2 = buildPayload(model, { faces: [], edges: [], instances: [outer] }, model.documentId)!;
    const r2 = paste(model, p2);
    const pastedOuter = model.definitions.get(model.active.instances.get(r2.instanceIds[0]!)!.definition)!;
    const innerDef = [...pastedOuter.mesh.instances.values()][0]!.definition;
    expect(innerDef).not.toBe(g.definition);
    expect(model.definitions.get(innerDef)!.mesh.faces.size).toBe(6);
  });

  it('a component copy shares its definition; Paste as Unique gets its own', () => {
    const model = new Model();
    const c = grouped(model, 'component');
    const p = viaText(buildPayload(model, { faces: [], edges: [], instances: [c] }, model.documentId)!);
    const shared = paste(model, p, Transform.translation(v(20, 0, 0)));
    expect(model.active.instances.get(shared.instanceIds[0]!)!.definition).toBe(c.definition);
    expect(model.instanceCount(c.definition)).toBe(2);
    const unique = paste(model, p, Transform.translation(v(40, 0, 0)), true);
    const u = model.active.instances.get(unique.instanceIds[0]!)!;
    expect(u.definition).not.toBe(c.definition);
    expect(model.definitions.get(u.definition)!.name).toMatch(/#2$/);
    expect(model.definitions.get(u.definition)!.kind).toBe('component');
  });

  it('pasting into another document makes a component there, and reuses it on the next paste', () => {
    const a = new Model();
    const c = grouped(a, 'component');
    a.transact('Paint', () => {
      [...a.definitions.get(c.definition)!.mesh.faces.values()][0]!.material = 'blue';
      c.material = 'gold:satin';
    });
    const p = viaText(buildPayload(a, { faces: [], edges: [], instances: [c] }, a.documentId)!);
    const b = new Model();
    const r1 = paste(b, p);
    const i1 = b.active.instances.get(r1.instanceIds[0]!)!;
    expect(i1.material).toBe('gold:satin');
    const def = b.definitions.get(i1.definition)!;
    expect(def.kind).toBe('component');
    expect([...def.mesh.faces.values()].some((f) => f.material === 'blue')).toBe(true);
    const r2 = paste(b, p, Transform.translation(v(20, 0, 0)));
    expect(b.active.instances.get(r2.instanceIds[0]!)!.definition).toBe(i1.definition);
  });

  it('pastes into the group being edited, in its world coordinates', () => {
    const model = new Model();
    const g = grouped(model, 'group');
    model.transact('Move', () => (model.active.instances.get(g.id)!.transform = Transform.translation(v(50, 0, 0))));
    const src = new Model();
    src.transact('Box', (m) => cube(m, 60, 0));
    const p = buildPayload(src, all(src.active), src.documentId)!;
    model.enter(g.id);
    paste(model, p);
    model.exit();
    const def = model.definitions.get(g.definition)!;
    expect(def.mesh.faces.size).toBe(12);
    // Stored in the group's own coordinates: world x 60 is local x 10.
    const xs = [...def.mesh.vertices.values()].map((q) => q.pos.x);
    expect(Math.max(...xs)).toBeCloseTo(20, 9);
  });

  it("refuses to paste a component into itself, and into a locked group", () => {
    const model = new Model();
    const c = grouped(model, 'component');
    const p = buildPayload(model, { faces: [], edges: [], instances: [c] }, model.documentId)!;
    model.enter(c.id);
    expect(() => paste(model, p)).toThrow(PasteError);
    // As unique it is a new definition, so that works.
    expect(paste(model, p, Transform.IDENTITY, true).instanceIds.length).toBe(1);
    model.exit();
    const g = grouped(model, 'group', 100);
    model.enter(g.id);
    setLocked(model.mesh.instances.get(g.id)!, true);
    expect(() => paste(model, p)).toThrow(/locked/);
  });

  it('cut = copy + erase as one undo step; undo restores; locked items refuse, hidden ones stay', () => {
    const model = new Model();
    model.transact('Box', (m) => cube(m));
    const g = grouped(model, 'group', 30);
    const items = all(model.active);
    const p = buildPayload(model, items, model.documentId)!;
    model.transact('Cut', (m) => eraseItems(m, items));
    expect(model.active.isEmpty).toBe(true);
    expect(model.undoName).toBe('Cut');
    model.undo();
    expect(model.active.faces.size).toBe(0); // the cube went into the group
    expect(model.active.instances.has(g.id)).toBe(true);
    paste(model, p, Transform.translation(v(0, 50, 0)));
    expect(model.active.instances.size).toBe(2);

    const lockedOne = model.active.instances.get(g.id)!;
    model.transact('Lock', () => setLocked(lockedOne, true), { allowLocked: true });
    expect(() => model.transact('Cut', (m) => eraseItems(m, { faces: [], edges: [], instances: [lockedOne] }))).toThrow(LockedError);
    expect(model.active.instances.has(g.id)).toBe(true);

    const hiddenOne = [...model.active.instances.values()].find((i) => i.id !== g.id)!;
    model.transact('Hide', () => setHidden(hiddenOne, true), { allowLocked: true });
    expect(buildPayload(model, { faces: [], edges: [], instances: [hiddenOne] }, model.documentId)).toBeNull();
    model.transact('Cut', (m) => eraseItems(m, { faces: [], edges: [], instances: [hiddenOne] }));
    expect(model.active.instances.has(hiddenOne.id)).toBe(true);
  });

  it('copies of locked groups paste unlocked', () => {
    const model = new Model();
    const g = grouped(model, 'group');
    model.transact('Lock', () => setLocked(g, true), { allowLocked: true });
    const p = viaText(buildPayload(model, { faces: [], edges: [], instances: [g] }, model.documentId)!);
    const r = paste(model, p, Transform.translation(v(20, 0, 0)));
    expect(model.active.instances.get(r.instanceIds[0]!)!.locked).toBeUndefined();
  });
});

describe('clipboard: untrusted text', () => {
  const good = () => {
    const model = new Model();
    grouped(model, 'component', 30);
    model.transact('Box', (m) => cube(m));
    return buildPayload(model, all(model.active), 'src')!;
  };

  it('ignores text that is not ours', () => {
    expect(parseClipboardText('hello')).toBeNull();
    expect(parseClipboardText('')).toBeNull();
    expect(parseClipboardText(null)).toBeNull();
    expect(parseClipboardText('{"a": 1}')).toBeNull();
  });

  it('rejects damaged, oversized or malformed payloads with a message', () => {
    const bad = (text: string) => {
      const r = parseClipboardText(text);
      expect(r && !r.ok).toBe(true);
      return r && !r.ok ? r.error : '';
    };
    expect(bad(`${CLIPBOARD_HEADER}\n{not json`)).toMatch(/damaged/);
    expect(bad(`${CLIPBOARD_HEADER}\n${' '.repeat(CLIPBOARD_LIMITS.maxChars + 1)}`)).toMatch(/too large/);
    const p = good();
    const mutate = (fn: (x: any) => void) => {
      const x = JSON.parse(JSON.stringify(p));
      fn(x);
      return bad(serializePayload(x));
    };
    expect(mutate((x) => (x.type = 'other'))).toMatch(/not ShapeUp3d/);
    expect(mutate((x) => (x.version = 99))).toMatch(/newer/);
    expect(mutate((x) => (x.geometry.vertices[0][1] = 'NaN'))).toMatch(/vertex/);
    expect(mutate((x) => (x.geometry.vertices[0][1] = 1e300))).toMatch(/vertex/);
    expect(mutate((x) => x.geometry.faces[0][1].push(999999))).toMatch(/geometry/);
    expect(mutate((x) => (x.geometry.edges[0][1] = 424242))).toMatch(/Missing vertex|geometry/);
    expect(mutate((x) => (x.geometry.instances[0][1] = 777))).toMatch(/missing definition/);
    expect(mutate((x) => (x.geometry.instances[0][2] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toMatch(/flat/);
    expect(mutate((x) => (x.definitions[0].mesh.instances = [[999999, x.definitions[0].id, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]]]))).toMatch(/contains itself/);
    expect(mutate((x) => (x.definitions = 'nope'))).toMatch(/not a list/);
    expect(mutate((x) => (x.geometry = null))).toMatch(/missing/);
    expect(
      mutate((x) => {
        x.geometry.vertices = Array.from({ length: CLIPBOARD_LIMITS.maxVertices + 1 }, (_, i) => [i + 1, i, 0, 0]);
      }),
    ).toMatch(/too many vertices/);
  });

  it('maps colours this palette does not know to the nearest swatch', () => {
    const p = good();
    const x = JSON.parse(JSON.stringify(p));
    x.geometry.faces[0][4] = 'custom-teal:satin';
    x.materials['custom-teal:satin'] = '#00897c';
    x.geometry.faces[1][4] = 'mystery';
    const r = parseClipboardText(serializePayload(x));
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    expect(r.payload.geometry.faces[0]![4]).toBe('teal:satin');
    expect(r.payload.geometry.faces[1]!.length).toBe(4);
    expect(nearestMaterial('#ff0000')).toBe('red');
  });
});
