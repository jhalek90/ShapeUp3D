import type { Face, Instance, Mesh } from './Mesh';
import type { Model } from './Model';

// Painting: the operations behind the Paint Bucket and the agent's `paint` tool.
// Run them inside model.transact. Rules (see materials.ts): a face's own material
// wins over its group's; painting a group/component from outside sets the
// instance's material; painting inside one sets face materials, which components
// share between copies. Edges have no colour.

/** Sets (or with null, clears) the material of faces. Returns how many changed. */
export function paintFaces(faces: Iterable<Face>, material: string | null): number {
  let n = 0;
  for (const f of faces) {
    if (f.material === material) continue;
    f.material = material;
    n++;
  }
  return n;
}

/** Sets (or clears) the instance-level material of groups/components. */
export function paintInstances(instances: Iterable<Instance>, material: string | null): number {
  let n = 0;
  for (const i of instances) {
    if ((i.material ?? null) === material) continue;
    if (material) i.material = material;
    else delete i.material;
    n++;
  }
  return n;
}

/**
 * Shift-click: the face and every face connected to it through shared edges that
 * has the same material (a flood fill).
 */
export function connectedSameMaterial(mesh: Mesh, start: Face): Face[] {
  const seen = new Set<Face>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const f = stack.pop()!;
    for (const e of mesh.faceEdges(f)) {
      for (const g of e.faces) {
        if (seen.has(g) || g.material !== start.material) continue;
        seen.add(g);
        stack.push(g);
      }
    }
  }
  return [...seen];
}

/** Ctrl-click: every face of the mesh with this material. */
export function facesWithMaterial(mesh: Mesh, material: string | null): Face[] {
  return [...mesh.faces.values()].filter((f) => f.material === material);
}

/** The colour the open group shows its unpainted faces in (the innermost painted instance on the edit path). */
export function contextMaterial(model: Model): string | null {
  let mesh = model.mesh;
  let found: string | null = null;
  for (const id of model.editPath) {
    const inst = mesh.instances.get(id);
    const def = inst && model.definitions.get(inst.definition);
    if (!inst || !def) break;
    if (inst.material) found = inst.material;
    mesh = def.mesh;
  }
  return found;
}

/** The colour a face of the active mesh shows (its own, else its group's). */
export function effectiveFaceMaterial(model: Model, face: Face): string | null {
  return face.material ?? contextMaterial(model);
}

export interface MaterialUsage {
  /** Material id, or null for faces showing the default. */
  material: string | null;
  /** Faces with this as their own material (counted once per definition). */
  faces: number;
  /** Instances painted with it. */
  instances: number;
}

/** Materials used in the model, with counts, most used first. Components count their faces once. */
export function materialUsage(model: Model): MaterialUsage[] {
  const usage = new Map<string | null, MaterialUsage>();
  const at = (m: string | null) => usage.get(m) ?? usage.set(m, { material: m, faces: 0, instances: 0 }).get(m)!;
  // Only meshes placed in the model (not definitions left over from deleted groups), each once.
  const meshes = new Set<Mesh>();
  model.traverse((mesh) => meshes.add(mesh), { includeHidden: true });
  for (const mesh of meshes) {
    for (const f of mesh.faces.values()) if (f.material) at(f.material).faces++;
    for (const i of mesh.instances.values()) if (i.material) at(i.material).instances++;
  }
  return [...usage.values()].sort((a, b) => b.faces + b.instances - (a.faces + a.instances));
}
