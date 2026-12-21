import { describe, expect, it } from 'vitest';
import { parseDocument, serializeDocument } from '../io/document';
import { Transform } from './affine';
import { copyInstance, explode, makeGroup } from './groups';
import { Vec3 } from './math';
import type { Instance, Mesh } from './Mesh';
import { LockedError, Model } from './Model';
import { drawPolyline } from './ops';
import {
  makeUnique,
  nodeLabel,
  outlinerTree,
  renameDefinition,
  reparent,
  reparentProblem,
  resolvePath,
  setHidden,
  setInstanceName,
  setLocked,
} from './outliner';
import { pushPull } from './pushpull';
import { analyzeMesh } from './solid';

function box(m: Mesh, x = 0, size = 10) {
  drawPolyline(m, [new Vec3(x, 0, 0), new Vec3(x + size, 0, 0), new Vec3(x + size, size, 0), new Vec3(x, size, 0)], true);
  pushPull(m, [...m.faces.values()].find((f) => f.normal.z < -0.99 && f.outer.every((v) => v.pos.x >= x - 1e-9))!, -size);
}

/** A model with a component box and two more copies of it (3 instances of one definition). */
function threeCopies(): { model: Model; insts: Instance[] } {
  const model = new Model();
  model.transact('Box', (m) => box(m));
  const first = model.transact('Component', (m, mdl) => makeGroup(mdl, m, [...m.faces.values()], [], [], 'component'))!;
  const insts = [first];
  for (const dx of [20, 40]) insts.push(model.transact('Copy', (m, mdl) => copyInstance(mdl, m, first, Transform.translation(new Vec3(dx, 0, 0)))));
  return { model, insts };
}

const mm = { unit: 'mm' as const, precision: 2 };
const roundTrip = (model: Model) => {
  const back = new Model();
  back.replace(parseDocument(serializeDocument(model.toDocumentJSON(), mm)).model);
  return back;
};

describe('outliner tree', () => {
  it('lists groups and components with counts, nested children and labels', () => {
    const { model, insts } = threeCopies();
    model.transact('Name', () => setInstanceName(insts[1]!, 'Left'));
    // Group the first copy inside a group.
    const outer = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [insts[0]!], 'group'))!;
    const tree = outlinerTree(model);
    expect(tree).toHaveLength(3);
    const g = tree.find((n) => n.id === outer.id)!;
    expect(g.kind).toBe('group');
    expect(g.children).toHaveLength(1);
    expect(g.children[0]!.path).toEqual([outer.id, g.children[0]!.id]);
    expect(g.children[0]!.instanceCount).toBe(3);
    const left = tree.find((n) => n.name === 'Left')!;
    expect(nodeLabel(left)).toBe('Left <Component 1>');
    expect(nodeLabel(g)).toBe(g.definitionName);
    expect(resolvePath(model, g.children[0]!.path)!.instance.definition).toBe(insts[1]!.definition);
  });
});

describe('Make Unique', () => {
  it('gives one copy its own definition so edits no longer reach the others', () => {
    const { model, insts } = threeCopies();
    const shared = insts[0]!.definition;
    const def = model.transact('Make Unique', (_m, mdl) => makeUnique(mdl, insts[2]!), { scope: 'all' })!;
    expect(def.id).not.toBe(shared);
    expect(def.name).toBe('Component 1 #2');
    expect(model.instanceCount(shared)).toBe(2);
    expect(model.instanceCount(def.id)).toBe(1);
    // Same geometry, its own copy.
    expect(analyzeMesh(def.mesh).volume).toBeCloseTo(1000, 6);
    expect(def.mesh === model.definitions.get(shared)!.mesh).toBe(false);
    // Editing the unique copy leaves the shared definition alone.
    model.enter(insts[2]!.id);
    model.transact('Push', (m) => pushPull(m, [...m.faces.values()].find((f) => f.normal.z > 0.99)!, 5));
    model.exitAll();
    expect(analyzeMesh(model.definitions.get(def.id)!.mesh).volume).toBeCloseTo(1500, 6);
    expect(analyzeMesh(model.definitions.get(shared)!.mesh).volume).toBeCloseTo(1000, 6);
    for (const d of model.definitions.values()) expect(d.mesh.validate()).toEqual([]);
  });

  it('does nothing for a definition used once', () => {
    const { model, insts } = threeCopies();
    model.transact('Unique', (_m, mdl) => makeUnique(mdl, insts[0]!), { scope: 'all' });
    model.transact('Unique', (_m, mdl) => makeUnique(mdl, insts[1]!), { scope: 'all' });
    expect(model.transact('Unique', (_m, mdl) => makeUnique(mdl, insts[2]!), { scope: 'all' })).toBeNull();
    expect(new Set(insts.map((i) => model.mesh.instances.get(i.id)!.definition)).size).toBe(3);
  });

  it('works on the copy that is open for editing', () => {
    const { model, insts } = threeCopies();
    const shared = insts[1]!.definition;
    model.enter(insts[1]!.id);
    // While open, the definition holds world coordinates (x 20..30).
    const def = model.transact('Unique', (_m, mdl) => {
      const outer = mdl.mesh.instances.get(insts[1]!.id)!;
      return makeUnique(mdl, outer);
    }, { scope: 'all' })!;
    expect(model.activeDefinition).toBe(def);
    model.transact('Push', (m) => pushPull(m, [...m.faces.values()].find((f) => f.normal.z > 0.99)!, 5));
    model.exitAll();
    expect(analyzeMesh(model.definitions.get(shared)!.mesh).volume).toBeCloseTo(1000, 6);
    expect(analyzeMesh(model.definitions.get(def.id)!.mesh).volume).toBeCloseTo(1500, 6);
    // Both back in their own coordinates (low corner at the origin).
    for (const id of [shared, def.id]) {
      const xs = [...model.definitions.get(id)!.mesh.vertices.values()].map((v) => v.pos.x);
      expect(Math.min(...xs)).toBeCloseTo(0, 9);
    }
  });

  it('undoes and redoes as one step and survives save/load', () => {
    const { model, insts } = threeCopies();
    const before = JSON.stringify(model.toJSON());
    model.transact('Make Unique', (_m, mdl) => makeUnique(mdl, insts[0]!), { scope: 'all' });
    const after = JSON.stringify(model.toJSON());
    expect(model.undo()).toBe('Make Unique');
    expect(JSON.stringify(model.toJSON())).toBe(before);
    expect(model.redo()).toBe('Make Unique');
    expect(JSON.stringify(model.toJSON())).toBe(after);
    const back = roundTrip(model);
    expect(back.definitions.size).toBe(2);
    expect(outlinerTree(back).map((n) => n.instanceCount).sort()).toEqual([1, 2, 2]);
  });
});

describe('renaming', () => {
  it('renames the definition (all copies) and instances separately, undoably', () => {
    const { model, insts } = threeCopies();
    const def = insts[0]!.definition;
    model.transact('Rename', (_m, mdl) => renameDefinition(mdl, def, '  M3   bolt '), { scope: 'all' });
    expect(model.definitions.get(def)!.name).toBe('M3 bolt');
    expect(outlinerTree(model).every((n) => n.definitionName === 'M3 bolt')).toBe(true);
    model.transact('Name', () => setInstanceName(insts[1]!, 'Front'), { scope: 'all' });
    expect(() => model.transact('Rename', (_m, mdl) => renameDefinition(mdl, def, '   '))).toThrow(/empty/);
    const back = roundTrip(model);
    expect(back.definitions.get(def)!.name).toBe('M3 bolt');
    expect(back.mesh.instances.get(insts[1]!.id)!.name).toBe('Front');
    model.undo();
    expect(model.mesh.instances.get(insts[1]!.id)!.name).toBeUndefined();
    model.undo();
    expect(model.definitions.get(def)!.name).toBe('Component 1');
    model.redo();
    expect(model.definitions.get(def)!.name).toBe('M3 bolt');
  });
});

describe('hide and lock', () => {
  it('hidden instances are skipped by traverse (not drawn or exported) but listed', () => {
    const { model, insts } = threeCopies();
    model.transact('Hide', () => setHidden(insts[1]!, true), { scope: 'all' });
    let meshes = 0;
    model.traverse(() => meshes++);
    expect(meshes).toBe(3); // root + two visible copies
    meshes = 0;
    model.traverse(() => meshes++, { includeHidden: true });
    expect(meshes).toBe(4);
    expect(outlinerTree(model).find((n) => n.id === insts[1]!.id)!.hidden).toBe(true);
    // Opening a hidden group shows it while it's open.
    model.enter(insts[1]!.id);
    meshes = 0;
    model.traverse(() => meshes++);
    expect(meshes).toBe(4);
  });

  it('refuses to move, erase, explode, paint or open a locked instance; renaming still works', () => {
    const { model, insts } = threeCopies();
    const locked = insts[0]!;
    model.transact('Lock', () => setLocked(locked, true), { scope: 'all' });
    const state = JSON.stringify(model.toJSON());
    expect(() => model.transact('Move', (m) => (m.instances.get(locked.id)!.transform = Transform.translation(new Vec3(1, 0, 0))))).toThrow(LockedError);
    expect(() => model.transact('Erase', (m) => m.instances.delete(locked.id))).toThrow(/locked/);
    expect(() => model.transact('Explode', (m, mdl) => explode(mdl, m, m.instances.get(locked.id)!))).toThrow(LockedError);
    expect(() => model.transact('Paint', (m) => (m.instances.get(locked.id)!.material = 'red'))).toThrow(LockedError);
    expect(JSON.stringify(model.toJSON())).toBe(state);
    expect(model.undoName).toBe('Lock');
    expect(model.enter(locked.id)).toBe(false);
    // Another copy shares the definition: editing it would change the locked one too.
    expect(model.enter(insts[1]!.id)).toBe(true);
    expect(() => model.transact('Push', (m) => pushPull(m, [...m.faces.values()].find((f) => f.normal.z > 0.99)!, 5))).toThrow(/Component 1 is locked/);
    model.exitAll();
    // Unlocked copies still move; renames are allowed.
    model.transact('Move other', (m) => (m.instances.get(insts[2]!.id)!.transform = Transform.translation(new Vec3(0, 5, 0))));
    model.transact('Rename', (_m, mdl) => renameDefinition(mdl, locked.definition, 'Fixed'), { scope: 'all', allowLocked: true });
    expect(model.definitions.get(locked.definition)!.name).toBe('Fixed');
    // Live previews don't move it either.
    const placed = model.mesh.instances.get(locked.id)!.transform.toArray();
    model.beginPreview();
    model.showPreview((m) => (m.instances.get(locked.id)!.transform = Transform.translation(new Vec3(9, 0, 0))));
    expect(model.mesh.instances.get(locked.id)!.transform.toArray()).toEqual(placed);
    model.endPreview();
  });

  it('saves names and flags as format 4 and still opens format 3 files', () => {
    const { model, insts } = threeCopies();
    model.transact('Props', () => {
      setHidden(insts[0]!, true);
      setLocked(insts[1]!, true);
      setInstanceName(insts[2]!, 'Spare');
      insts[2]!.material = 'red';
    }, { scope: 'all' });
    const text = serializeDocument(model.toDocumentJSON(), mm);
    expect(JSON.parse(text).version).toBe(4);
    const back = roundTrip(model);
    const get = (i: Instance) => back.mesh.instances.get(i.id)!;
    expect(get(insts[0]!).hidden).toBe(true);
    expect(get(insts[1]!).locked).toBe(true);
    expect(get(insts[2]!)).toMatchObject({ name: 'Spare', material: 'red' });
    expect(JSON.stringify(back.toDocumentJSON())).toBe(JSON.stringify(model.toDocumentJSON()));

    // A format 3 file (no attributes) loads unchanged.
    const v3 = JSON.parse(serializeDocument(threeCopies().model.toDocumentJSON(), mm));
    v3.version = 3;
    const old = parseDocument(JSON.stringify(v3));
    expect(old.model.root.instances!.every((r) => r.length === 3)).toBe(true);

    // Malformed attributes are dropped, not trusted.
    const bad = JSON.parse(text);
    bad.model.root.instances[0][4] = { name: 42, hidden: 'yes', locked: true };
    const cleaned = parseDocument(JSON.stringify(bad));
    expect(cleaned.model.root.instances![0]![4]).toEqual({ locked: true });
  });
});

describe('re-parenting', () => {
  it('moves a component into a group and back out, staying in place', () => {
    const { model, insts } = threeCopies();
    const group = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [insts[0]!], 'group'))!;
    const before = new Model();
    before.replace(model.toJSON());
    const worldBox = (mdl: Model) => {
      const xs: number[] = [];
      mdl.traverse((mesh, t) => {
        for (const v of mesh.vertices.values()) xs.push(t.apply(v.pos).x);
      });
      return [Math.min(...xs), Math.max(...xs), xs.length];
    };
    const moved = model.transact('Move Into', (_m, mdl) => reparent(mdl, [insts[2]!.id], [group.id]), { scope: 'all' });
    expect(model.mesh.instances.has(insts[2]!.id)).toBe(false);
    expect(model.definitions.get(group.definition)!.mesh.instances.get(moved.id)).toBe(moved);
    expect(worldBox(model)).toEqual(worldBox(before));
    const out = model.transact('Move Out', (_m, mdl) => reparent(mdl, [group.id, moved.id], []), { scope: 'all' });
    expect(model.mesh.instances.get(out.id)).toBe(out);
    expect(worldBox(model)).toEqual(worldBox(before));
    model.undo();
    model.undo();
    expect(model.mesh.instances.has(insts[2]!.id)).toBe(true);
  });

  it('refuses cycles', () => {
    const { model, insts } = threeCopies();
    const group = model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [], [insts[0]!], 'group'))!;
    const inner = [...model.definitions.get(group.definition)!.mesh.instances.values()][0]!;
    expect(reparentProblem(model, [group.id], [group.id, inner.id])).toMatch(/inside itself/);
    // Putting the group inside a copy of the component it contains would nest the component in itself.
    expect(reparentProblem(model, [group.id], [insts[1]!.id])).toMatch(/copy of itself/);
    expect(reparentProblem(model, [insts[1]!.id], [])).toMatch(/already/);
  });
});
