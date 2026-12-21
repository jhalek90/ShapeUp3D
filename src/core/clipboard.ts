import { Transform } from './affine';
import { getMaterial, hexToInt, PALETTE, type Finish, FINISHES } from './materials';
import { Vec3 } from './math';
import { copyInstanceProps, Mesh, type CurveKind, type Edge, type Face, type Instance, type MeshJSON } from './Mesh';
import type { DefinitionKind, Model } from './Model';
import { eraseEdges, eraseFaces } from './ops';
import { uniqueDefinitionName } from './outliner';
import { copyGeometry } from './transform';

// Copy / Cut / Paste. What is copied is a small self-contained payload: the loose
// geometry (in world coordinates, as the active mesh stores it) and the groups/
// components, with every definition they use (in their own coordinates). The same
// JSON goes to the system clipboard, so copying between two open ShapeUp tabs works.
// Text from the system clipboard is untrusted: parseClipboardText checks its size,
// shape and counts before anything is built from it.

export const CLIPBOARD_MIME = 'application/x-shapeup3d+json';
/** First line of the plain-text form, so a paste can tell ours from other text. */
export const CLIPBOARD_HEADER = 'ShapeUp3d clipboard v1';
export const CLIPBOARD_VERSION = 1;

/** Limits for a payload from the system clipboard (anything bigger is refused, not built). */
export const CLIPBOARD_LIMITS = {
  /** Characters of JSON. */
  maxChars: 20_000_000,
  /** Vertices / edges / faces summed over the geometry and all definitions. */
  maxVertices: 300_000,
  maxEdges: 600_000,
  maxFaces: 300_000,
  maxInstances: 20_000,
  maxDefinitions: 2_000,
  /** Nesting of groups inside groups. */
  maxDepth: 32,
  /** Coordinates beyond this (mm) are nonsense. */
  maxCoordinate: 1e7,
};

export interface ClipboardDefinition {
  id: number;
  name: string;
  kind: DefinitionKind;
  /** In the definition's own coordinates. */
  mesh: MeshJSON;
}

export interface ClipboardPayload {
  type: 'shapeup3d-clipboard';
  version: number;
  /** Which open document it was copied from (components share definitions only within it). */
  source: string;
  /** When it was copied (ms since 1970), so the newest of two clipboards wins. */
  time: number;
  /** Loose faces/edges and the top-level groups/components, in world coordinates. */
  geometry: MeshJSON;
  definitions: ClipboardDefinition[];
  /** Colour of every material id used ("#rrggbb"), so another file can match it. */
  materials: Record<string, string>;
}

export interface CopyItems {
  faces: readonly Face[];
  edges: readonly Edge[];
  instances: readonly Instance[];
}

/**
 * Erases items of the active mesh (Delete, and the second half of Cut). Hidden
 * groups/components are kept: hidden means "not there", so nothing acts on them.
 * Locked ones make the surrounding transact throw LockedError.
 */
export function eraseItems(mesh: Mesh, items: CopyItems): void {
  eraseFaces(mesh, items.faces.filter((f) => mesh.faces.get(f.id) === f));
  eraseEdges(mesh, items.edges.filter((e) => mesh.edges.get(e.id) === e));
  for (const inst of items.instances) if (!inst.hidden) mesh.instances.delete(inst.id);
}

/** Counts for status messages ("3 faces, 1 group"). */
export function describePayload(p: ClipboardPayload): string {
  const faces = p.geometry.faces.length;
  const edges = p.geometry.edges.length;
  const insts = p.geometry.instances ?? [];
  const kinds = new Map(p.definitions.map((d) => [d.id, d.kind]));
  const groups = insts.filter((r) => kinds.get(r[1]) === 'group').length;
  const comps = insts.length - groups;
  const parts: string[] = [];
  const n = (k: number, one: string, many: string) => k && parts.push(`${k} ${k === 1 ? one : many}`);
  n(faces, 'face', 'faces');
  if (!faces) n(edges, 'edge', 'edges');
  n(groups, 'group', 'groups');
  n(comps, 'component', 'components');
  return parts.join(', ') || 'nothing';
}

/**
 * Builds a payload from items of the model's active mesh. Hidden groups/components
 * are left out (hidden = not there). Returns null when nothing is left to copy.
 */
export function buildPayload(model: Model, items: CopyItems, source: string): ClipboardPayload | null {
  const active = model.active;
  const faces = items.faces.filter((f) => active.faces.get(f.id) === f);
  const edges = items.edges.filter((e) => active.edges.get(e.id) === e);
  const instances = items.instances.filter((i) => active.instances.get(i.id) === i && !i.hidden);
  if (faces.length + edges.length + instances.length === 0) return null;

  const temp = new Mesh();
  if (faces.length || edges.length) copyGeometry(active, faces, edges, (p) => p, temp);
  for (const i of instances) {
    const copy = temp.addInstance(i.definition, i.transform);
    copyInstanceProps(i, copy, { flags: false });
  }

  // Every definition reachable from the copied instances, in its own coordinates.
  const definitions: ClipboardDefinition[] = [];
  const seen = new Set<number>();
  const stack = instances.map((i) => i.definition);
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const d = model.definitions.get(id);
    if (!d) continue;
    let mesh = d.mesh.toJSON();
    if (d.frame) {
      const local = new Mesh();
      local.load(mesh);
      local.applyTransform(d.frame.inverse());
      mesh = local.toJSON();
    }
    delete mesh.guides;
    definitions.push({ id: d.id, name: d.name, kind: d.kind, mesh });
    for (const inner of d.mesh.instances.values()) stack.push(inner.definition);
  }

  const geometry = temp.toJSON();
  delete geometry.guides;
  const payload: ClipboardPayload = { type: 'shapeup3d-clipboard', version: CLIPBOARD_VERSION, source, time: Date.now(), geometry, definitions, materials: {} };
  for (const id of usedMaterials(payload)) {
    const m = getMaterial(id);
    if (m) payload.materials[id] = m.colour;
  }
  return payload;
}

function usedMaterials(p: ClipboardPayload): Set<string> {
  const out = new Set<string>();
  for (const mesh of [p.geometry, ...p.definitions.map((d) => d.mesh)]) {
    for (const f of mesh.faces) if (f[4]) out.add(f[4]);
    for (const i of mesh.instances ?? []) if (i[3]) out.add(i[3]);
  }
  return out;
}

/** The plain-text form: a header line, then the JSON. */
export function serializePayload(p: ClipboardPayload): string {
  return `${CLIPBOARD_HEADER}\n${JSON.stringify(p)}`;
}

export type ParseResult = { ok: true; payload: ClipboardPayload } | { ok: false; error: string };

/**
 * Reads clipboard text. Returns null if it isn't ShapeUp3d clipboard data at all (some
 * other text: the caller falls back to the in-app clipboard), or a plain error message
 * when it claims to be ours but is damaged, too big or malformed. Never throws.
 */
export function parseClipboardText(text: string | null | undefined): ParseResult | null {
  if (typeof text !== 'string') return null;
  const t = text.trimStart();
  let json: string;
  if (t.startsWith(CLIPBOARD_HEADER)) json = t.slice(CLIPBOARD_HEADER.length);
  else if (t.startsWith('{') && t.slice(0, 200).includes('"shapeup3d-clipboard"')) json = t;
  else return null;
  if (json.length > CLIPBOARD_LIMITS.maxChars) return { ok: false, error: `The clipboard data is too large to paste (over ${CLIPBOARD_LIMITS.maxChars / 1e6} MB).` };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, error: 'The clipboard data is damaged (not valid JSON); nothing was pasted.' };
  }
  try {
    return { ok: true, payload: checkPayload(raw) };
  } catch (err) {
    return { ok: false, error: `The clipboard data can't be pasted: ${(err as Error).message}` };
  }
}

class PayloadError extends Error {}

const fail = (msg: string): never => {
  throw new PayloadError(msg);
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 2 ** 31;
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= CLIPBOARD_LIMITS.maxCoordinate;
const isVec = (x: unknown): x is [number, number, number] => Array.isArray(x) && x.length === 3 && x.every(isNum);
const arr = (x: unknown, what: string): unknown[] => (Array.isArray(x) ? x : fail(`${what} is not a list.`));
const str = (x: unknown, what: string, max = 200): string => (typeof x === 'string' && x.length <= max ? x : fail(`${what} is not a short text.`));
const CURVE_KINDS: readonly CurveKind[] = ['circle', 'arc', 'polygon'];

/** Checks the shape of untrusted JSON and returns a clean payload, or throws PayloadError. */
function checkPayload(raw: unknown): ClipboardPayload {
  if (!isObj(raw) || raw.type !== 'shapeup3d-clipboard') fail('it is not ShapeUp3d clipboard data.');
  const r = raw as Record<string, unknown>;
  if (!isInt(r.version) || r.version < 1) fail('unknown version.');
  if ((r.version as number) > CLIPBOARD_VERSION) fail('it comes from a newer ShapeUp3d; reload this tab to update.');
  const source = typeof r.source === 'string' ? r.source.slice(0, 100) : '';
  const time = typeof r.time === 'number' && Number.isFinite(r.time) ? r.time : 0;
  const totals = { vertices: 0, edges: 0, faces: 0, instances: 0 };
  const geometry = checkMesh(r.geometry, 'geometry', totals);
  const defsRaw = arr(r.definitions ?? [], 'definitions');
  if (defsRaw.length > CLIPBOARD_LIMITS.maxDefinitions) fail(`too many groups/components (over ${CLIPBOARD_LIMITS.maxDefinitions}).`);
  const definitions: ClipboardDefinition[] = defsRaw.map((d, i) => {
    if (!isObj(d)) return fail(`definition ${i} is malformed.`);
    if (!isInt(d.id)) fail(`definition ${i} has no id.`);
    if (d.kind !== 'group' && d.kind !== 'component') fail(`definition ${i} has an unknown kind.`);
    const name = str(d.name, `definition ${i} name`, 200).trim() || (d.kind === 'group' ? 'Group' : 'Component');
    return { id: d.id as number, name, kind: d.kind as DefinitionKind, mesh: checkMesh(d.mesh, `definition ${i}`, totals) };
  });
  const byId = new Map<number, ClipboardDefinition>();
  for (const d of definitions) {
    if (byId.has(d.id)) fail(`definition ${d.id} appears twice.`);
    byId.set(d.id, d);
  }
  // Every instance must point at a definition in the payload, with no cycles and bounded depth.
  for (const mesh of [geometry, ...definitions.map((d) => d.mesh)]) {
    for (const row of mesh.instances ?? []) if (!byId.has(row[1])) fail(`a group refers to missing definition ${row[1]}.`);
  }
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const depthOf = (id: number): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) fail('a group contains itself.');
    visiting.add(id);
    let d = 1;
    for (const row of byId.get(id)!.mesh.instances ?? []) d = Math.max(d, 1 + depthOf(row[1]));
    visiting.delete(id);
    if (d > CLIPBOARD_LIMITS.maxDepth) fail(`groups are nested more than ${CLIPBOARD_LIMITS.maxDepth} deep.`);
    depth.set(id, d);
    return d;
  };
  for (const d of definitions) depthOf(d.id);

  // Colours: keep the ids this palette knows; others go to the nearest swatch (or none).
  const materials: Record<string, string> = {};
  if (r.materials !== undefined) {
    if (!isObj(r.materials)) fail('materials is malformed.');
    for (const [id, hex] of Object.entries(r.materials as Record<string, unknown>).slice(0, 1000)) {
      if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex) && id.length <= 64) materials[id] = hex.toLowerCase();
    }
  }
  const payload: ClipboardPayload = { type: 'shapeup3d-clipboard', version: CLIPBOARD_VERSION, source, time, geometry, definitions, materials };
  remapMaterials(payload);

  // Finally build each mesh once: Mesh.load and validate() catch broken references and loops.
  for (const [what, mesh] of [['geometry', geometry], ...definitions.map((d) => [`definition ${d.id}`, d.mesh] as const)] as const) {
    const m = new Mesh();
    try {
      m.load(mesh);
    } catch (err) {
      fail(`${what}: ${(err as Error).message}.`);
    }
    const problems = m.validate();
    if (problems.length) fail(`${what}: ${problems[0]}.`);
  }
  return payload;
}

function checkMesh(raw: unknown, what: string, totals: { vertices: number; edges: number; faces: number; instances: number }): MeshJSON {
  if (!isObj(raw)) return fail(`${what} is missing.`);
  const L = CLIPBOARD_LIMITS;
  const vertices = arr(raw.vertices, `${what} vertices`);
  const edges = arr(raw.edges, `${what} edges`);
  const faces = arr(raw.faces, `${what} faces`);
  const curves = arr(raw.curves ?? [], `${what} curves`);
  const instances = arr(raw.instances ?? [], `${what} groups`);
  totals.vertices += vertices.length;
  totals.edges += edges.length;
  totals.faces += faces.length;
  totals.instances += instances.length;
  if (totals.vertices > L.maxVertices) fail(`too many vertices (over ${L.maxVertices}).`);
  if (totals.edges > L.maxEdges) fail(`too many edges (over ${L.maxEdges}).`);
  if (totals.faces > L.maxFaces) fail(`too many faces (over ${L.maxFaces}).`);
  if (totals.instances > L.maxInstances) fail(`too many groups/components (over ${L.maxInstances}).`);

  const ids = new Set<number>();
  const fresh = (id: unknown, kind: string): number => {
    if (!isInt(id)) fail(`${what}: a ${kind} has a bad id.`);
    if (ids.has(id as number)) fail(`${what}: id ${id as number} is used twice.`);
    ids.add(id as number);
    return id as number;
  };
  const out: MeshJSON = { nextId: 1, vertices: [], edges: [], faces: [], curves: [], instances: [] };
  for (const v of vertices) {
    if (!Array.isArray(v) || v.length !== 4 || !isNum(v[1]) || !isNum(v[2]) || !isNum(v[3])) fail(`${what}: a vertex is malformed.`);
    const row = v as unknown[];
    out.vertices.push([fresh(row[0], 'vertex'), row[1] as number, row[2] as number, row[3] as number]);
  }
  for (const c of curves) {
    if (!Array.isArray(c) || c.length !== 5 || !CURVE_KINDS.includes(c[1] as CurveKind)) fail(`${what}: a curve is malformed.`);
    const row = c as unknown[];
    const center = row[2] === null ? null : isVec(row[2]) ? (row[2] as number[]) : fail(`${what}: a curve centre is malformed.`);
    const normal = row[3] === null ? null : isVec(row[3]) ? (row[3] as number[]) : fail(`${what}: a curve normal is malformed.`);
    const radius = row[4] === null ? null : isNum(row[4]) ? (row[4] as number) : fail(`${what}: a curve radius is malformed.`);
    out.curves!.push([fresh(row[0], 'curve'), row[1] as CurveKind, center, normal, radius]);
  }
  for (const e of edges) {
    if (!Array.isArray(e) || e.length !== 5 || !isInt(e[1]) || !isInt(e[2]) || !isInt(e[3]) || !isInt(e[4])) fail(`${what}: an edge is malformed.`);
    const row = e as number[];
    out.edges.push([fresh(row[0], 'edge'), row[1]!, row[2]!, row[3]! & 7, row[4]!]);
  }
  for (const f of faces) {
    if (!Array.isArray(f) || f.length < 4 || f.length > 5) fail(`${what}: a face is malformed.`);
    const row = f as unknown[];
    const loop = (l: unknown): number[] => (Array.isArray(l) && l.length >= 3 && l.length <= 100_000 && l.every(isInt) ? (l as number[]) : fail(`${what}: a face loop is malformed.`));
    const holes = arr(row[2], `${what} face holes`);
    if (holes.length > 10_000) fail(`${what}: a face has too many holes.`);
    if (!isVec(row[3])) fail(`${what}: a face normal is malformed.`);
    const base: [number, number[], number[][], [number, number, number]] = [fresh(row[0], 'face'), loop(row[1]), holes.map(loop), row[3] as [number, number, number]];
    out.faces.push(row[4] === undefined || row[4] === null ? base : [...base, str(row[4], `${what} face colour`, 64)]);
  }
  for (const i of instances) {
    if (!Array.isArray(i) || i.length < 3 || i.length > 5 || !isInt(i[1])) fail(`${what}: a group is malformed.`);
    const row = i as unknown[];
    const m = row[2];
    if (!Array.isArray(m) || m.length !== 12 || !m.every(isNum)) fail(`${what}: a group placement is malformed.`);
    const t = new Transform(m as number[]);
    if (Math.abs(t.determinant()) < 1e-12) fail(`${what}: a group placement is flat (zero scale).`);
    const material = row[3] === undefined || row[3] === null ? null : str(row[3], `${what} group colour`, 64);
    const attrs: { name?: string; hidden?: boolean; locked?: boolean } = {};
    if (row[4] !== undefined) {
      if (!isObj(row[4])) fail(`${what}: group attributes are malformed.`);
      const a = row[4] as Record<string, unknown>;
      if (typeof a.name === 'string' && a.name.trim()) attrs.name = a.name.slice(0, 200);
      if (a.hidden === true) attrs.hidden = true;
      if (a.locked === true) attrs.locked = true;
    }
    const id = fresh(row[0], 'group');
    out.instances!.push(Object.keys(attrs).length ? [id, row[1] as number, m as number[], material, attrs] : material ? [id, row[1] as number, m as number[], material] : [id, row[1] as number, m as number[]]);
  }
  out.nextId = Math.max(0, ...ids) + 1;
  return out;
}

/** Material ids this palette knows stay; others map to the nearest swatch by their colour, or to none. */
function remapMaterials(p: ClipboardPayload): void {
  const cache = new Map<string, string | null>();
  const map = (id: string): string | null => {
    let m = cache.get(id);
    if (m === undefined) {
      m = getMaterial(id) ? id : nearestMaterial(p.materials[id], id.split(':')[1] as Finish | undefined);
      cache.set(id, m);
    }
    return m;
  };
  for (const mesh of [p.geometry, ...p.definitions.map((d) => d.mesh)]) {
    mesh.faces = mesh.faces.map((f) => {
      if (f.length < 5 || !f[4]) return f;
      const m = map(f[4]);
      return m ? [f[0], f[1], f[2], f[3], m] : [f[0], f[1], f[2], f[3]];
    });
    for (const row of mesh.instances ?? []) if (row[3]) row[3] = map(row[3]) as string;
  }
}

/** The palette material nearest a colour ("redmean" distance), keeping the finish when it is known. */
export function nearestMaterial(hex: string | undefined, finish?: Finish): string | null {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const rgb = (x: number) => [(x >> 16) & 255, (x >> 8) & 255, x & 255] as const;
  const [r, g, b] = rgb(hexToInt(hex.toLowerCase()));
  let best = PALETTE[0]!;
  let bestD = Infinity;
  for (const c of PALETTE) {
    const [r2, g2, b2] = rgb(hexToInt(c.hex));
    const rm = (r + r2) / 2;
    const d = (2 + rm / 256) * (r - r2) ** 2 + 4 * (g - g2) ** 2 + (2 + (255 - rm) / 256) * (b - b2) ** 2;
    if (d < bestD) [best, bestD] = [c, d];
  }
  return finish && FINISHES.includes(finish) && finish !== 'matte' ? `${best.id}:${finish}` : best.id;
}

/** Bounds of a payload's content (world coordinates), or null when it holds nothing with a position. */
export function payloadBounds(p: ClipboardPayload): { min: Vec3; max: Vec3 } | null {
  const defs = new Map(p.definitions.map((d) => [d.id, d]));
  const pts: Vec3[] = [];
  const collect = (mesh: MeshJSON, t: Transform, depth: number) => {
    if (depth > CLIPBOARD_LIMITS.maxDepth) return;
    for (const [, x, y, z] of mesh.vertices) pts.push(t.apply(new Vec3(x, y, z)));
    for (const row of mesh.instances ?? []) {
      const d = defs.get(row[1]);
      if (d) collect(d.mesh, t.multiply(new Transform(row[2])), depth + 1);
    }
  };
  collect(p.geometry, Transform.IDENTITY, 0);
  if (pts.length === 0) return null;
  return {
    min: new Vec3(Math.min(...pts.map((q) => q.x)), Math.min(...pts.map((q) => q.y)), Math.min(...pts.map((q) => q.z))),
    max: new Vec3(Math.max(...pts.map((q) => q.x)), Math.max(...pts.map((q) => q.y)), Math.max(...pts.map((q) => q.z))),
  };
}

/** Where a pasted copy attaches to the cursor: the low corner of its bounds. */
export function payloadAnchor(p: ClipboardPayload): Vec3 {
  return payloadBounds(p)?.min ?? Vec3.ZERO;
}

/** Thrown when a paste is refused (locked context, a component pasted into itself). */
export class PasteError extends Error {}

export interface PasteOptions {
  /** The current document's source token: components share definitions only when it matches. */
  source: string;
  /** Give each pasted component copy its own definition (Paste as Unique). */
  unique?: boolean;
}

export interface PasteResult {
  faceIds: number[];
  edgeIds: number[];
  instanceIds: number[];
}

/** The name of the group/component being edited if it (or one around it) is locked, else null. */
export function lockedContext(model: Model): string | null {
  let mesh = model.mesh;
  for (const id of model.editPath) {
    const inst = mesh.instances.get(id);
    const def = inst && model.definitions.get(inst.definition);
    if (!inst || !def) return null;
    if (inst.locked) return def.name;
    mesh = def.mesh;
  }
  return null;
}

/**
 * Pastes a payload into `mesh` (the model's active mesh) through `t`, inside
 * `model.transact`. Only the active mesh changes (new definitions may be added, none
 * existing is edited), so the default scope is enough.
 * Groups are copied deeply; component copies share their definition when pasted
 * into the document they came from (unless `unique`), else one new definition per
 * copied component is made (or an identical one already pasted is reused).
 */
export function pastePayload(model: Model, mesh: Mesh, p: ClipboardPayload, t: Transform, opts: PasteOptions): PasteResult {
  const refused = checkPaste(model, p, opts);
  if (refused) throw new PasteError(refused);
  const sameDoc = sharesDefinitions(p, opts);
  const defs = new Map(p.definitions.map((d) => [d.id, d]));
  const made = new Map<number, number>();

  const fresh = (pd: ClipboardDefinition, name: string): number => {
    const def = model.addDefinition(pd.kind, name);
    def.mesh.load(pd.mesh);
    for (const inner of def.mesh.instances.values()) inner.definition = resolve(inner.definition, false);
    return def.id;
  };
  const resolve = (pid: number, unique: boolean): number => {
    const pd = defs.get(pid);
    if (!pd) throw new PasteError('The clipboard data refers to a missing group.');
    const existing = model.definitions.get(pid);
    if (pd.kind === 'component' && !unique && sameDoc && existing?.kind === 'component') return pid;
    if (pd.kind === 'component' && unique) return fresh(pd, uniqueDefinitionName(model, existing?.name ?? pd.name));
    const known = made.get(pid);
    if (known !== undefined && pd.kind === 'component') return known;
    let id: number | undefined;
    if (pd.kind === 'component' && !sameDoc) id = findSameComponent(model, pd);
    id ??= fresh(pd, pd.kind === 'component' && !sameDoc && [...model.definitions.values()].some((d) => d.name === pd.name) ? uniqueDefinitionName(model, pd.name) : pd.name);
    made.set(pid, id);
    return id;
  };

  const before = { faces: new Set(mesh.faces.keys()), edges: new Set(mesh.edges.keys()) };
  const temp = new Mesh();
  temp.load(p.geometry);
  if (temp.faces.size || temp.edges.size) copyGeometry(temp, temp.faces.values(), temp.edges.values(), (q) => t.apply(q), mesh);
  const instanceIds: number[] = [];
  for (const inst of temp.instances.values()) {
    const defId = resolve(inst.definition, opts.unique === true);
    const placed = mesh.addInstance(defId, t.multiply(inst.transform));
    copyInstanceProps(inst, placed, { flags: false });
    instanceIds.push(placed.id);
  }
  return {
    faceIds: [...mesh.faces.keys()].filter((id) => !before.faces.has(id)),
    edgeIds: [...mesh.edges.keys()].filter((id) => !before.edges.has(id)),
    instanceIds,
  };
}

function sharesDefinitions(p: ClipboardPayload, opts: PasteOptions): boolean {
  return p.source !== '' && p.source === opts.source;
}

/**
 * Why a paste into the model's active context would be refused, or null if it can go
 * ahead: the context (or a group around it) is locked, or a component copy would land
 * inside itself.
 */
export function checkPaste(model: Model, p: ClipboardPayload, opts: PasteOptions): string | null {
  const locked = lockedContext(model);
  if (locked) return `${locked} is locked: unlock it in the Outliner to paste into it.`;
  if (opts.unique || !sharesDefinitions(p, opts) || model.editPath.length === 0) return null;
  // Definitions open for editing (the edit path): a shared component can't go inside itself.
  const openDefs = new Set<number>();
  let m = model.mesh;
  for (const id of model.editPath) {
    const inst = m.instances.get(id);
    const def = inst && model.definitions.get(inst.definition);
    if (!def) break;
    openDefs.add(def.id);
    m = def.mesh;
  }
  const kinds = new Map(p.definitions.map((d) => [d.id, d.kind]));
  // Shared components are the ones that may contain an open definition (groups are copied).
  const shared = new Set<number>();
  const visit = (rows: MeshJSON['instances'], depth: number) => {
    for (const row of rows ?? []) {
      if (kinds.get(row[1]) === 'component' && model.definitions.get(row[1])?.kind === 'component') shared.add(row[1]);
      else if (depth < CLIPBOARD_LIMITS.maxDepth) visit(p.definitions.find((d) => d.id === row[1])?.mesh.instances, depth + 1);
    }
  };
  visit(p.geometry.instances, 0);
  for (const id of shared) {
    for (const d of containedDefinitions(model, id)) {
      if (openDefs.has(d)) return `Can't paste ${model.definitions.get(id)?.name ?? 'a component'} inside itself. Use Paste as Unique, or close it first.`;
    }
  }
  return null;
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

/**
 * A component already in the model with the same name and the same geometry (e.g. the
 * one made by pasting from the same other file before), so repeated pastes share it.
 * Only for components without nested groups (their ids differ between files).
 */
function findSameComponent(model: Model, pd: ClipboardDefinition): number | undefined {
  if ((pd.mesh.instances ?? []).length) return undefined;
  const key = (m: MeshJSON) => JSON.stringify([m.vertices, m.edges, m.faces, m.curves ?? []]);
  let want: string | null = null;
  for (const d of model.definitions.values()) {
    if (d.kind !== 'component' || d.frame || d.mesh.instances.size) continue;
    if (d.name !== pd.name && d.name.replace(/ #\d+$/, '') !== pd.name.replace(/ #\d+$/, '')) continue;
    want ??= key(pd.mesh);
    const have = d.mesh.toJSON();
    // Curves only in use are written by toJSON; the payload came from toJSON too.
    if (key(have) === want && model.instanceCount(d.id) > 0) return d.id;
  }
  return undefined;
}
