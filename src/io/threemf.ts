import { allMaterials, getMaterial, hexToInt } from '../core/materials';
import { buildFromTriangles } from '../core/importMesh';
import { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import type { Triangle } from '../core/stl';
import type { Model } from '../core/Model';
import { materialsForExport, type ExportMaterial, type MaterialsForExport } from './materialsForExport';
import { readZip, writeZip } from './zip';

// 3MF export (and import of 3MF files, ours first): an OPC zip with
// [Content_Types].xml, _rels/.rels and 3D/3dmodel.model. Colours: one entry per
// colour × finish in use, with the object's pid/pindex as its main colour and
// pid/p1 on the triangles that differ. By default triangles point into a Materials
// extension <m:colorgroup> (what Bambu Studio / OrcaSlicer read), with a parallel
// core <basematerials> group that keeps the names ("Red (satin)") but isn't
// referenced; option 'basematerials' points triangles at the named group instead.
// Geometry is in world millimetres, so build items have no transforms.
// See docs/3mf-colours.md.

export const CORE_NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
export const MATERIAL_NS = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MODEL_REL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
export const MODEL_PATH = '3D/3dmodel.model';

/** The colour unpainted faces get when a file has colours (the viewport's face colour). */
export const DEFAULT_EXPORT_COLOR = '#f4f4f2';

export interface Write3MFOptions {
  /** Stored as the model's Title metadata. */
  title?: string;
  /**
   * What triangles' colours point at: a Materials extension colour group (default;
   * read by Bambu Studio and OrcaSlicer) or the core base materials (named).
   */
  colours?: ColourMode;
}

export type ColourMode = 'colorgroup' | 'basematerials';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** A coordinate with at most 6 decimals (well below TOL), no exponent, no "-0". */
function num(x: number): string {
  const r = Math.round(x * 1e6) / 1e6;
  return r === 0 ? '0' : String(r);
}

/**
 * The 3dmodel.model XML for export data. Objects sharing an `instanceId` (parts of
 * one body, see materialsForExport's `parts`) become mesh objects under one
 * components object named after the body; every other object is one mesh object.
 * A file whose only material is the unpainted default gets no materials at all.
 */
export function write3MFModel(data: MaterialsForExport, options: Write3MFOptions = {}): string {
  const plainOnly = data.materials.every((m) => m.id === 'default');
  const materials: ExportMaterial[] = plainOnly ? [] : data.materials;
  const group = materials.length > 0 && (options.colours ?? 'colorgroup') === 'colorgroup';
  const out: string[] = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(`<model unit="millimeter" xml:lang="en-US" xmlns="${CORE_NS}"${group ? ` xmlns:m="${MATERIAL_NS}"` : ''}>`);
  if (options.title) out.push(` <metadata name="Title">${esc(options.title)}</metadata>`);
  out.push(' <metadata name="Application">ShapeUp3d</metadata>');
  out.push(' <resources>');
  let nextId = 1;
  let pid = 0;
  if (materials.length) {
    pid = nextId++;
    out.push(`  <basematerials id="${pid}">`);
    for (const m of materials) out.push(`   <base name="${esc(m.name)}" displaycolor="${m.displayColor}"/>`);
    out.push('  </basematerials>');
  }
  if (group) {
    // Same entries in the same order; the triangles use this one.
    pid = nextId++;
    out.push(`  <m:colorgroup id="${pid}">`);
    for (const m of materials) out.push(`   <m:color color="${m.displayColor}"/>`);
    out.push('  </m:colorgroup>');
  }

  // Bodies in order: objects with the same instanceId (or loose geometry) together.
  const bodies = new Map<string, MaterialsForExport['objects']>();
  for (const o of data.objects) {
    const key = o.instanceId === undefined ? 'loose' : `i${o.instanceId}`;
    let list = bodies.get(key);
    if (!list) bodies.set(key, (list = []));
    list.push(o);
  }

  const items: number[] = [];
  for (const parts of bodies.values()) {
    const ids: number[] = [];
    for (const o of parts) {
      const id = nextId++;
      ids.push(id);
      const name = parts.length > 1 ? (o.part ?? o.name) : o.name;
      // The object's own colour is the one most of its triangles have.
      let main = -1;
      if (pid) {
        const counts = new Map<number, number>();
        for (const m of o.triangleMaterial) if (m >= 0) counts.set(m, (counts.get(m) ?? 0) + 1);
        let best = 0;
        for (const [m, n] of counts) if (n > best) [main, best] = [m, n];
      }
      out.push(`  <object id="${id}" type="model" name="${esc(name)}"${main >= 0 ? ` pid="${pid}" pindex="${main}"` : ''}>`);
      out.push('   <mesh>');
      out.push('    <vertices>');
      const v = o.vertices;
      for (let i = 0; i < v.length; i += 3) out.push(`     <vertex x="${num(v[i]!)}" y="${num(v[i + 1]!)}" z="${num(v[i + 2]!)}"/>`);
      out.push('    </vertices>');
      out.push('    <triangles>');
      const t = o.triangles;
      for (let i = 0, k = 0; i < t.length; i += 3, k++) {
        const m = o.triangleMaterial[k]!;
        const prop = main >= 0 && m >= 0 && m !== main ? ` pid="${pid}" p1="${m}"` : '';
        out.push(`     <triangle v1="${t[i]}" v2="${t[i + 1]}" v3="${t[i + 2]}"${prop}/>`);
      }
      out.push('    </triangles>');
      out.push('   </mesh>');
      out.push('  </object>');
    }
    if (ids.length === 1) {
      items.push(ids[0]!);
      continue;
    }
    const id = nextId++;
    out.push(`  <object id="${id}" type="model" name="${esc(parts[0]!.name)}">`);
    out.push('   <components>');
    for (const c of ids) out.push(`    <component objectid="${c}"/>`);
    out.push('   </components>');
    out.push('  </object>');
    items.push(id);
  }
  out.push(' </resources>');
  out.push(' <build>');
  for (const id of items) out.push(`  <item objectid="${id}"/>`);
  out.push(' </build>');
  out.push('</model>');
  return out.join('\n') + '\n';
}

/** A complete .3mf package (zip bytes) for export data. */
export async function write3MF(data: MaterialsForExport, options: Write3MFOptions = {}): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const types =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<Types xmlns="${CONTENT_TYPES_NS}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '</Types>\n';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<Relationships xmlns="${RELS_NS}">` +
    `<Relationship Target="/${MODEL_PATH}" Id="rel0" Type="${MODEL_REL}"/>` +
    '</Relationships>\n';
  return writeZip([
    { name: '[Content_Types].xml', data: enc.encode(types) },
    { name: '_rels/.rels', data: enc.encode(rels) },
    { name: MODEL_PATH, data: enc.encode(write3MFModel(data, options)) },
  ]);
}

export interface Export3MFOptions extends Write3MFOptions {
  /** Only these top-level bodies (and the loose faces in `faceIds` if `includeLoose`). */
  instances?: readonly Instance[];
  includeLoose?: boolean;
  faceIds?: ReadonlySet<number>;
  /** Instances to leave out with their contents (hidden ones). */
  skipInstance?: (inst: Instance) => boolean;
}

/** The model as 3MF export data: one object per placed mesh, unpainted faces in the default colour. */
export function modelExportData(model: Model, options: Export3MFOptions = {}): MaterialsForExport {
  return materialsForExport(model, {
    instances: options.instances,
    includeLoose: options.includeLoose,
    faceIds: options.faceIds,
    skipInstance: options.skipInstance,
    defaultColor: DEFAULT_EXPORT_COLOR,
    parts: true,
  });
}

// ---- Reading ---------------------------------------------------------------

/** A 3MF transform as a 3×4 row-major matrix: p' = p·M (3MF's convention), 12 numbers. */
export type Matrix3x4 = number[];
const IDENTITY: Matrix3x4 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

export interface Parsed3MFMesh {
  vertices: number[];
  triangles: number[];
  /** Per triangle: a property reference "pid:index", or null for none. */
  props: (string | null)[];
}

export interface Parsed3MFObject {
  id: string;
  name: string;
  type: string;
  /** The object's default property (for triangles without their own). */
  pid?: string;
  pindex?: string;
  mesh?: Parsed3MFMesh;
  components?: { objectId: string; transform: Matrix3x4 }[];
}

export interface Parsed3MFProperty {
  name: string;
  /** "#RRGGBBAA" (or "#RRGGBB" as written). */
  color: string;
}

export interface Parsed3MF {
  unit: string;
  /** Millimetres per file unit. */
  scale: number;
  metadata: Record<string, string>;
  /** Base materials and colour-group colours by "pid:index". */
  properties: Map<string, Parsed3MFProperty>;
  objects: Map<string, Parsed3MFObject>;
  build: { objectId: string; transform: Matrix3x4 }[];
}

const UNIT_MM: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[k]!;
  });
}

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const name = m[1]!.includes(':') && !m[1]!.startsWith('xml') ? m[1]!.slice(m[1]!.indexOf(':') + 1) : m[1]!;
    out[name] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return out;
}

function matrix(s: string | undefined): Matrix3x4 {
  if (!s) return IDENTITY;
  const n = s.trim().split(/\s+/).map(Number);
  return n.length === 12 && n.every(Number.isFinite) ? n : IDENTITY;
}

/**
 * Reads a 3dmodel.model document: meshes, components, build items, base materials
 * and colour groups (Materials extension). A small tag scanner rather than a DOM
 * parser so it also runs in Node; namespace prefixes are ignored.
 */
export function parse3MFModel(xml: string): Parsed3MF {
  const src = xml.replace(/<!--[\s\S]*?-->/g, '');
  const result: Parsed3MF = { unit: 'millimeter', scale: 1, metadata: {}, properties: new Map(), objects: new Map(), build: [] };
  let object: Parsed3MFObject | null = null;
  let group: { id: string; n: number; kind: string } | null = null;
  const groups: { id: string; n: number; kind: string }[] = [];
  let metaName: string | null = null;
  let metaStart = 0;
  const tag = /<(\/?)([\w:.-]+)([^>]*?)(\/?)>/g;
  for (let m = tag.exec(src); m; m = tag.exec(src)) {
    const closing = m[1] === '/';
    const name = m[2]!.slice(m[2]!.indexOf(':') + 1);
    const selfClosing = m[4] === '/';
    if (closing) {
      if (name === 'object') object = null;
      else if (name === 'basematerials' || name === 'colorgroup') group = null;
      else if (name === 'metadata' && metaName) {
        result.metadata[metaName] = decodeEntities(src.slice(metaStart, m.index).trim());
        metaName = null;
      }
      continue;
    }
    const a = attrs(m[3]!);
    switch (name) {
      case 'model':
        result.unit = a.unit ?? 'millimeter';
        result.scale = UNIT_MM[result.unit] ?? 1;
        break;
      case 'metadata':
        if (!selfClosing && a.name) {
          metaName = a.name;
          metaStart = m.index + m[0].length;
        }
        break;
      case 'basematerials':
      case 'colorgroup':
        if (!selfClosing) groups.push((group = { id: a.id ?? '', n: 0, kind: name }));
        break;
      case 'base':
        if (group) result.properties.set(`${group.id}:${group.n++}`, { name: a.name ?? '', color: a.displaycolor ?? '#FFFFFF' });
        break;
      case 'color':
        if (group) result.properties.set(`${group.id}:${group.n++}`, { name: '', color: a.color ?? '#FFFFFF' });
        break;
      case 'object':
        object = { id: a.id ?? '', name: a.name ?? '', type: a.type ?? 'model', pid: a.pid, pindex: a.pindex };
        result.objects.set(object.id, object);
        if (selfClosing) object = null;
        break;
      case 'mesh':
        if (object) object.mesh = { vertices: [], triangles: [], props: [] };
        break;
      case 'vertex':
        object?.mesh?.vertices.push(Number(a.x), Number(a.y), Number(a.z));
        break;
      case 'triangle': {
        const mesh = object?.mesh;
        if (!mesh) break;
        mesh.triangles.push(Number(a.v1), Number(a.v2), Number(a.v3));
        const pid = a.pid ?? object!.pid;
        const index = a.p1 ?? (a.pid ? undefined : object!.pindex);
        mesh.props.push(pid !== undefined && index !== undefined ? `${pid}:${index}` : null);
        break;
      }
      case 'component':
        if (object) (object.components ??= []).push({ objectId: a.objectid ?? '', transform: matrix(a.transform) });
        break;
      case 'item':
        result.build.push({ objectId: a.objectid ?? '', transform: matrix(a.transform) });
        break;
    }
  }
  // A colour group written alongside a base material group with the same colours
  // (our files) takes the names from it, so finishes survive the round trip.
  const colours = (g: { id: string; n: number }) => Array.from({ length: g.n }, (_, i) => result.properties.get(`${g.id}:${i}`)!);
  for (const cg of groups.filter((g) => g.kind === 'colorgroup')) {
    const entries = colours(cg);
    const named = groups.find((g) => g.kind === 'basematerials' && g.n === cg.n && colours(g).every((b, i) => b.color.toUpperCase() === entries[i]!.color.toUpperCase()));
    if (named) colours(named).forEach((b, i) => (entries[i]!.name = b.name));
  }
  return result;
}

/** The model part of a .3mf package. Throws a readable error if it has none. */
export async function read3MF(bytes: Uint8Array): Promise<Parsed3MF> {
  const entries = await readZip(bytes);
  const dec = new TextDecoder();
  // The start part is named in _rels/.rels; fall back to the usual path.
  const rels = entries.find((e) => e.name === '_rels/.rels');
  let path = MODEL_PATH;
  if (rels) {
    const m = /Target\s*=\s*"\/?([^"]+\.model)"/i.exec(dec.decode(rels.data));
    if (m) path = m[1]!;
  }
  const entry = entries.find((e) => e.name === path) ?? entries.find((e) => e.name.toLowerCase().endsWith('.model'));
  if (!entry) throw new Error('This 3MF file has no 3D model part.');
  return parse3MFModel(dec.decode(entry.data));
}

export interface FlatPart {
  /** The mesh object's name (or "Part n"). */
  name: string;
  /** Flat x, y, z in millimetres (build and component transforms applied). */
  vertices: number[];
  triangles: number[];
  /** Per triangle: a "pid:index" key into `properties`, or null. */
  props: (string | null)[];
}

export interface FlatBody {
  /** The build item's object name (or "3MF n"). */
  name: string;
  parts: FlatPart[];
}

function mul(a: Matrix3x4, b: Matrix3x4): Matrix3x4 {
  // Row vectors: p·A·B. Both are 4×3 with an implied [0 0 0 1] column.
  const r: number[] = [];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 3; j++) {
      let s = i === 3 ? b[9 + j]! : 0;
      for (let k = 0; k < 3; k++) s += a[i * 3 + k]! * b[k * 3 + j]!;
      r.push(s);
    }
  }
  return r;
}

const det3 = (m: Matrix3x4) =>
  m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);

/** Build items as bodies of placed meshes, in millimetres. */
export function flatten3MF(parsed: Parsed3MF): FlatBody[] {
  const bodies: FlatBody[] = [];
  for (const [n, item] of parsed.build.entries()) {
    const root = parsed.objects.get(item.objectId);
    if (!root || root.type === 'support' || root.type === 'other') continue;
    const parts: FlatPart[] = [];
    const walk = (o: Parsed3MFObject, t: Matrix3x4, depth: number) => {
      if (depth > 32) return; // guard against component cycles
      if (o.mesh) {
        const v = o.mesh.vertices;
        const vertices: number[] = [];
        const s = parsed.scale;
        for (let i = 0; i < v.length; i += 3) {
          const [x, y, z] = [v[i]!, v[i + 1]!, v[i + 2]!];
          vertices.push(
            (x * t[0]! + y * t[3]! + z * t[6]! + t[9]!) * s,
            (x * t[1]! + y * t[4]! + z * t[7]! + t[10]!) * s,
            (x * t[2]! + y * t[5]! + z * t[8]! + t[11]!) * s,
          );
        }
        let triangles = o.mesh.triangles;
        if (det3(t) < 0) {
          // A mirroring transform turns triangles inside out: rewind them.
          triangles = [];
          for (let i = 0; i < o.mesh.triangles.length; i += 3) triangles.push(o.mesh.triangles[i]!, o.mesh.triangles[i + 2]!, o.mesh.triangles[i + 1]!);
        }
        parts.push({ name: o.name || `Part ${parts.length + 1}`, vertices, triangles, props: o.mesh.props });
      }
      for (const c of o.components ?? []) {
        const child = parsed.objects.get(c.objectId);
        if (child) walk(child, mul(c.transform, t), depth + 1);
      }
    };
    walk(root, item.transform, 0);
    if (parts.length) bodies.push({ name: root.name || `3MF ${n + 1}`, parts });
  }
  return bodies;
}

/**
 * The palette material for a 3MF colour: an exact match of our own names and
 * colours ("Red (satin)" + its displaycolor), else the nearest palette colour
 * (matte). Null for our "Default" entry.
 */
export function materialForProperty(p: Parsed3MFProperty): string | null {
  const hex = p.color.slice(0, 7).toLowerCase();
  if (p.name === 'Default' && hex === DEFAULT_EXPORT_COLOR) return null;
  const all = allMaterials();
  const exact = all.find((m) => m.name === p.name && m.colour === hex);
  if (exact) return exact.id;
  if (!/^#[0-9a-f]{6}$/.test(hex)) return null;
  const c = hexToInt(hex);
  const rgb = (x: number) => [(x >> 16) & 255, (x >> 8) & 255, x & 255];
  const [r, g, b] = rgb(c);
  let best: string | null = null;
  let bestD = Infinity;
  for (const m of all) {
    if (m.finish !== 'matte') continue;
    const [r2, g2, b2] = rgb(hexToInt(m.colour));
    // Weighted RGB distance ("redmean"), good enough to pick a swatch.
    const rm = (r! + r2!) / 2;
    const d = (2 + rm / 256) * (r! - r2!) ** 2 + 4 * (g! - g2!) ** 2 + (2 + (255 - rm) / 256) * (b! - b2!) ** 2;
    if (d < bestD) [best, bestD] = [m.id, d];
  }
  return best && getMaterial(best) ? best : null;
}

export interface Import3MFResult {
  instances: Instance[];
  triangles: number;
  faces: number;
  skipped: number;
  /** Colours that weren't ours and were matched to the nearest swatch. */
  approximated: number;
}

/**
 * Adds a parsed 3MF to `mesh` (the active mesh, inside a transaction): one group
 * per build item named after it; a multi-part item gets one nested group per
 * part. Faces keep their colours (ours exactly, others as the nearest swatch);
 * component sharing and transforms are baked into plain geometry.
 */
export function import3MF(model: Model, mesh: Mesh, parsed: Parsed3MF): Import3MFResult {
  const result: Import3MFResult = { instances: [], triangles: 0, faces: 0, skipped: 0, approximated: 0 };
  const colour = new Map<string, string | null>();
  for (const [key, p] of parsed.properties) {
    const id = materialForProperty(p);
    colour.set(key, id);
    const m = getMaterial(id);
    if (m && !(m.name === p.name && m.colour === p.color.slice(0, 7).toLowerCase())) result.approximated++;
  }
  const fill = (target: Mesh, part: FlatPart) => {
    const at = (i: number) => new Vec3(part.vertices[3 * i]!, part.vertices[3 * i + 1]!, part.vertices[3 * i + 2]!);
    const tris: Triangle[] = [];
    const materials: (string | null)[] = [];
    for (let i = 0, k = 0; i < part.triangles.length; i += 3, k++) {
      tris.push([at(part.triangles[i]!), at(part.triangles[i + 1]!), at(part.triangles[i + 2]!)]);
      const p = part.props[k];
      materials.push(p ? (colour.get(p) ?? null) : null);
    }
    const painted = materials.some((m) => m !== null);
    const stats = buildFromTriangles(target, tris, 1, painted ? { materials, fallback: null } : undefined);
    result.triangles += stats.triangles;
    result.faces += stats.faces;
    result.skipped += stats.skipped;
  };
  for (const body of flatten3MF(parsed)) {
    const def = model.addDefinition('group', body.name);
    if (body.parts.length === 1) fill(def.mesh, body.parts[0]!);
    else {
      for (const part of body.parts) {
        const inner = model.addDefinition('group', part.name);
        fill(inner.mesh, part);
        def.mesh.addInstance(inner.id);
      }
    }
    result.instances.push(mesh.addInstance(def.id));
  }
  return result;
}
