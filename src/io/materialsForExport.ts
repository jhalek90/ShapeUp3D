import { allMaterials, getMaterial, type Finish } from '../core/materials';
import type { Instance, Vertex } from '../core/Mesh';
import type { Model } from '../core/Model';
import { triangulateFaceVertices } from '../core/triangulate';

// Colours for export (preparation for 3MF, see docs/3mf-colours.md): the model as
// indexed triangle meshes, one per printable body, with a material index per
// triangle into a list of the materials actually used. A 3MF writer only has to
// turn this into <m:basematerials> + <object><mesh> XML. STL export ignores colours.

export interface ExportMaterial {
  /** Position in `materials` (what triangles refer to; 3MF's pindex / p1). */
  index: number;
  /** Material id ("red", "red:satin"), or "default" for the defaultColor entry. */
  id: string;
  /** "Red", "Red (satin)": 3MF basematerials have no finish attribute, so it goes in the name. */
  name: string;
  /** sRGB with alpha, "#RRGGBBFF", as 3MF's displaycolor wants it. */
  displayColor: string;
  finish: Finish;
}

export interface ExportObject {
  /** Group/component name, or "Model" for loose top-level geometry. */
  name: string;
  /** Id of the top-level instance it came from; undefined for loose geometry. */
  instanceId?: number;
  /**
   * With `parts`: the name of the group/component this mesh belongs to (the
   * innermost one on its path). Objects with the same `instanceId` make one body.
   */
  part?: string;
  /** Flat x, y, z in world millimetres; shared corners are welded. */
  vertices: number[];
  /** Flat v1, v2, v3 indices into vertices, counter-clockwise seen from outside. */
  triangles: number[];
  /** Per triangle: index into materials, or -1 for the default look (unpainted). */
  triangleMaterial: number[];
}

export interface MaterialsForExport {
  materials: ExportMaterial[];
  objects: ExportObject[];
}

export interface MaterialsForExportOptions {
  /**
   * Only these top-level instances (of the root mesh), and loose geometry only if
   * `includeLoose`. Default: everything.
   */
  instances?: readonly Instance[];
  /** With `instances`, also export the root mesh's loose faces (default false). */
  includeLoose?: boolean;
  /**
   * sRGB "#rrggbb" for unpainted faces. Given, they get a "Default" material entry
   * (id "default") instead of index -1, so a writer can colour every triangle.
   */
  defaultColor?: string;
  /**
   * One object per placed mesh (a group nested in a body is its own object, with
   * `part` set) instead of one per top-level body. Each closed mesh then stays a
   * clean solid even where nested parts touch or overlap.
   */
  parts?: boolean;
  /** Instances to leave out with everything inside them (e.g. hidden ones). */
  skipInstance?: (inst: Instance) => boolean;
  /** Only these of the root mesh's loose faces (by id), when loose faces are exported. */
  faceIds?: ReadonlySet<number>;
}

const DEFAULT_ID = 'default';

/** "#rrggbb" → "#RRGGBBFF". */
function displayColor(hex: string): string {
  return `${hex.toUpperCase()}FF`;
}

/**
 * The model's bodies as indexed triangle meshes with per-triangle material indices.
 * One object per top-level group/component instance (its nested instances
 * included) plus one for the root mesh's loose faces, if any. A face shows its own
 * material, else the innermost painted instance's on its path, else the default
 * (materials.ts). Mirrored placements have their windings reversed so solids stay
 * outward. `materials` lists only materials in use, in palette order (the default
 * entry, if any, first).
 */
export function materialsForExport(model: Model, options: MaterialsForExportOptions = {}): MaterialsForExport {
  const only = options.instances ? new Set(options.instances.map((i) => i.id)) : null;
  const includeLoose = !only || !!options.includeLoose;
  const defaultHex = options.defaultColor ? options.defaultColor.toLowerCase() : null;

  // Objects keyed by top-level instance id (-1 = loose root geometry), or by placed
  // mesh with `parts`; built in traversal order.
  type Body = { name: string; instanceId?: number; part?: string; vertices: number[]; triangles: number[]; ids: (string | null)[] };
  const bodies = new Map<number | string, Body>();
  let visit = 0;

  model.traverse((mesh, t, path) => {
    visit++;
    if (mesh.faces.size === 0) return;
    const top = path[0];
    if (top ? only && !only.has(top.id) : !includeLoose) return;
    if (options.skipInstance && path.some(options.skipInstance)) return;
    const key = options.parts ? `${visit}` : top ? top.id : -1;
    let body = bodies.get(key);
    if (!body) {
      const def = top && model.definitions.get(top.definition);
      body = { name: def ? def.name : 'Model', instanceId: top?.id, vertices: [], triangles: [], ids: [] };
      if (options.parts) body.part = path.length ? (model.definitions.get(path[path.length - 1]!.definition)?.name ?? body.name) : body.name;
      bodies.set(key, body);
    }
    // Innermost painted instance on the path: what unpainted faces show.
    let inherited: string | null = null;
    for (const inst of path) if (inst.material) inherited = inst.material;
    const mirrored = t.isMirroring();
    const identity = t.isIdentity();
    // Weld by vertex: faces of one placed mesh share Vertex objects.
    const index = new Map<Vertex, number>();
    const at = (v: Vertex): number => {
      let i = index.get(v);
      if (i === undefined) {
        const p = identity ? v.pos : t.apply(v.pos);
        i = body!.vertices.length / 3;
        body!.vertices.push(p.x, p.y, p.z);
        index.set(v, i);
      }
      return i;
    };
    const faceIds = path.length === 0 ? options.faceIds : undefined;
    for (const f of mesh.faces.values()) {
      if (faceIds && !faceIds.has(f.id)) continue;
      const material = getMaterial(f.material ?? inherited)?.id ?? null;
      for (const [a, b, c] of triangulateFaceVertices(f)) {
        if (mirrored) body.triangles.push(at(a), at(c), at(b));
        else body.triangles.push(at(a), at(b), at(c));
        body.ids.push(material);
      }
    }
  });

  // Materials in use, in a stable order: the default entry, then palette order.
  const used = new Set<string | null>();
  for (const b of bodies.values()) for (const id of b.ids) used.add(id);
  const materials: ExportMaterial[] = [];
  const indexOf = new Map<string | null, number>();
  if (defaultHex && used.has(null)) {
    indexOf.set(null, materials.length);
    materials.push({ index: materials.length, id: DEFAULT_ID, name: 'Default', displayColor: displayColor(defaultHex), finish: 'matte' });
  }
  for (const m of allMaterials()) {
    if (!used.has(m.id)) continue;
    indexOf.set(m.id, materials.length);
    materials.push({ index: materials.length, id: m.id, name: m.name, displayColor: displayColor(m.colour), finish: m.finish });
  }

  const objects: ExportObject[] = [...bodies.values()]
    .filter((b) => b.triangles.length > 0)
    .map((b) => ({
      name: b.name,
      ...(b.instanceId !== undefined ? { instanceId: b.instanceId } : {}),
      ...(b.part !== undefined ? { part: b.part } : {}),
      vertices: b.vertices,
      triangles: b.triangles,
      triangleMaterial: b.ids.map((id) => indexOf.get(id) ?? -1),
    }));
  return { materials, objects };
}
