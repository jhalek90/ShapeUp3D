import { Transform } from './affine';
import { copyInstanceProps, type Instance, type Mesh } from './Mesh';
import type { Definition, DefinitionKind, Model } from './Model';

// The Outliner: the tree of groups and components, and the operations on it (rename,
// Make Unique, hide/lock, move into another group). Nested instances are addressed by
// their path: instance ids from the top level down (ids are only unique per mesh).

export const MAX_NAME_LENGTH = 120;

export interface OutlinerNode {
  /** Instance ids from the top level down to this one. */
  path: number[];
  id: number;
  definition: number;
  kind: DefinitionKind;
  /** The definition's name (shared by all copies of a component). */
  definitionName: string;
  /** The instance's own name, '' when unset. */
  name: string;
  /** Copies of the definition in the whole model. */
  instanceCount: number;
  hidden: boolean;
  locked: boolean;
  material: string | null;
  /** True while this group is open for editing (on the edit path). */
  open: boolean;
  children: OutlinerNode[];
}

/** What a row shows: a group's name; a component's instance name (if any) and <definition name>. */
export function nodeLabel(n: Pick<OutlinerNode, 'kind' | 'name' | 'definitionName'>): string {
  if (n.kind === 'group') return n.name || n.definitionName;
  return n.name ? `${n.name} <${n.definitionName}>` : `<${n.definitionName}>`;
}

/** The tree of groups and components, hidden ones included. */
export function outlinerTree(model: Model): OutlinerNode[] {
  const counts = new Map<number, number>();
  const countIn = (m: Mesh) => {
    for (const i of m.instances.values()) counts.set(i.definition, (counts.get(i.definition) ?? 0) + 1);
  };
  countIn(model.mesh);
  for (const d of model.definitions.values()) countIn(d.mesh);
  const editPath = model.editPath;
  const walk = (mesh: Mesh, path: number[], seen: number[], onEditPath: boolean): OutlinerNode[] => {
    const out: OutlinerNode[] = [];
    for (const inst of mesh.instances.values()) {
      const def = model.definitions.get(inst.definition);
      if (!def || seen.includes(def.id)) continue;
      const p = [...path, inst.id];
      const open = onEditPath && editPath[path.length] === inst.id;
      out.push({
        path: p,
        id: inst.id,
        definition: def.id,
        kind: def.kind,
        definitionName: def.name,
        name: inst.name ?? '',
        instanceCount: counts.get(def.id) ?? 1,
        hidden: !!inst.hidden,
        locked: !!inst.locked,
        material: inst.material ?? null,
        open,
        children: walk(def.mesh, p, [...seen, def.id], open),
      });
    }
    return out;
  };
  return walk(model.mesh, [], [], true);
}

/** Finds an instance by path; also returns the mesh holding it. Null if the path is stale. */
export function resolvePath(model: Model, path: readonly number[]): { mesh: Mesh; instance: Instance; definition: Definition } | null {
  let mesh = model.mesh;
  let found: { mesh: Mesh; instance: Instance; definition: Definition } | null = null;
  for (const id of path) {
    const instance = mesh.instances.get(id);
    const definition = instance && model.definitions.get(instance.definition);
    if (!instance || !definition) return null;
    found = { mesh, instance, definition };
    mesh = definition.mesh;
  }
  return found;
}

/** Trims and limits a typed name; throws on an empty one. */
export function cleanName(name: string): string {
  const n = name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
  if (!n) throw new Error('A name cannot be empty.');
  return n;
}

/** Renames a definition: every copy of a component shows the new name. */
export function renameDefinition(model: Model, definitionId: number, name: string): void {
  const def = model.definitions.get(definitionId);
  if (!def) throw new Error('That group or component no longer exists.');
  def.name = cleanName(name);
}

/** Sets (or with '' clears) an instance's own name. */
export function setInstanceName(instance: Instance, name: string): void {
  const n = name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
  if (n) instance.name = n;
  else delete instance.name;
}

export function setHidden(instance: Instance, hidden: boolean): void {
  if (hidden) instance.hidden = true;
  else delete instance.hidden;
}

export function setLocked(instance: Instance, locked: boolean): void {
  if (locked) instance.locked = true;
  else delete instance.locked;
}

/** A definition name not used yet: "Bolt #2", "Bolt #3", ... */
export function uniqueDefinitionName(model: Model, base: string): string {
  const stem = base.replace(/ #\d+$/, '');
  const used = new Set([...model.definitions.values()].map((d) => d.name));
  for (let n = 2; ; n++) {
    const name = `${stem} #${n}`.slice(0, MAX_NAME_LENGTH);
    if (!used.has(name)) return name;
  }
}

/**
 * Make Unique: gives one copy of a component its own definition (a copy of the shared
 * one), so editing it no longer changes the other copies. Returns the new definition,
 * or null when the definition is used only once (nothing to do). Run inside
 * `model.transact(..., { scope: 'all' })`.
 */
export function makeUnique(model: Model, instance: Instance): Definition | null {
  const def = model.definitions.get(instance.definition);
  if (!def) throw new Error('That component no longer exists.');
  if (model.instanceCount(def.id) <= 1) return null;
  const copy = model.addDefinition(def.kind, uniqueDefinitionName(model, def.name));
  copy.mesh.load(def.mesh.toJSON());
  if (def.frame) {
    // This copy is the one open for editing: the new definition takes over the open
    // (world-coordinate) geometry, and the shared one goes back to its own coordinates.
    copy.frame = def.frame;
    def.mesh.applyTransform(def.frame.inverse());
    def.frame = undefined;
  }
  instance.definition = copy.id;
  return copy;
}

/** Definitions reachable from `id` (itself included). */
function containedDefinitions(model: Model, id: number): Set<number> {
  const out = new Set<number>();
  const stack = [id];
  while (stack.length) {
    const d = stack.pop()!;
    if (out.has(d)) continue;
    out.add(d);
    for (const i of model.definitions.get(d)?.mesh.instances.values() ?? []) stack.push(i.definition);
  }
  return out;
}

/** Why `path` can't be moved into the group at `target` ([] = top level), or null if it can. */
export function reparentProblem(model: Model, path: readonly number[], target: readonly number[]): string | null {
  const src = resolvePath(model, path);
  if (!src) return 'That item no longer exists.';
  if (target.length + 1 === path.length && target.every((id, i) => path[i] === id)) return 'It is already there.';
  if (target.length >= path.length && path.every((id, i) => target[i] === id)) return "A group can't go inside itself.";
  if (target.length) {
    const dst = resolvePath(model, target);
    if (!dst) return 'That group no longer exists.';
    if (containedDefinitions(model, src.definition.id).has(dst.definition.id)) return "A component can't go inside a copy of itself.";
  }
  return null;
}

/** World transform of the coordinates of the mesh at `path` (the instance chain), all groups closed. */
function meshToWorld(model: Model, path: readonly number[]): Transform {
  let t = Transform.IDENTITY;
  let mesh = model.mesh;
  for (const id of path) {
    const inst = mesh.instances.get(id)!;
    t = t.multiply(inst.transform);
    mesh = model.definitions.get(inst.definition)!.mesh;
  }
  return t;
}

/**
 * Moves a group/component into another group (or to the top level, target []),
 * keeping it where it is in the world. Every group must be closed (the outliner closes
 * them first). Returns the moved instance (it gets a new id in its new parent). Run
 * inside `model.transact(..., { scope: 'all' })`.
 */
export function reparent(model: Model, path: readonly number[], target: readonly number[]): Instance {
  if (model.editPath.length) throw new Error('Close the open group first.');
  const problem = reparentProblem(model, path, target);
  if (problem) throw new Error(problem);
  const src = resolvePath(model, path)!;
  const dstMesh = target.length ? resolvePath(model, target)!.definition.mesh : model.mesh;
  const world = meshToWorld(model, path.slice(0, -1)).multiply(src.instance.transform);
  const moved = dstMesh.addInstance(src.instance.definition, meshToWorld(model, target).inverse().multiply(world));
  copyInstanceProps(src.instance, moved);
  src.mesh.instances.delete(src.instance.id);
  return moved;
}
