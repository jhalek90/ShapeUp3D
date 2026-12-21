import { Transform } from '../core/affine';
import { arcAround, arcPoints, arcThroughPoints, circlePoints, drawCurve } from '../core/curves';
import { buildPayload, checkPaste, describePayload, eraseItems, pastePayload, payloadAnchor, type ClipboardPayload } from '../core/clipboard';
import { explode, instanceBounds, makeGroup } from '../core/groups';
import { FINISHES, getMaterial, parseMaterial, PALETTE, type Finish } from '../core/materials';
import { closestPointOnSegment, closestSegmentSegment, TOL, Vec3, type XYZ } from '../core/math';
import { flipAlong, mirrorItems } from '../core/mirror';
import { faceContainsPoint, type Edge, type Face, type Instance, type Mesh } from '../core/Mesh';
import { LockedError, type DefinitionKind, type Model } from '../core/Model';
import { drawPolyline, eraseEdges, eraseFaces } from '../core/ops';
import { rankOrientations, wallThickness, DEFAULT_OVERHANG_ANGLE, DEFAULT_WALL_THRESHOLD } from '../core/printChecks';
import { contextMaterial, materialUsage, paintFaces, paintInstances } from '../core/paint';
import { pushPull } from '../core/pushpull';
import { makeUnique, nodeLabel, outlinerTree, renameDefinition, resolvePath, setHidden, setInstanceName, setLocked, type OutlinerNode } from '../core/outliner';
import { analyzeMesh, analyzeModel, isWatertight, modelTriangles } from '../core/solid';
import { writeBinarySTL, type Triangle } from '../core/stl';
import { triangulateFace } from '../core/triangulate';
import { checkBodies, MIN_BODIES, SOLID_NAMES, solidOperation, type SolidOp } from '../solids/booleans';
import { edgesFromSelection, sharpEdges, treatTargets, DEFAULT_FILLET_SEGMENTS, type EdgeTarget } from '../solids/fillet';
import { loadManifold } from '../solids/manifold';
import { followMe, type FollowMeMode, type FollowMePath } from '../solids/sweep';
import { addThread, COARSE_PITCH, DEFAULT_CLEARANCE, DEFAULT_SEGMENTS, describeThread, parseThreadSize, planThread, resolveWall, suggestNominal, threadLabel } from '../solids/thread';
import { transformTargets, type Targets } from '../tools/targets';
import type { Selection } from '../app/Selection';

// The agent tools, one handler per tool in packages/mcp/src/catalog.mjs. They work on the model and
// selection only (plus an optional view for screenshots/camera), so they run in Node
// tests without a browser. Every model change goes through model.transact as one undo
// step named "Agent: <tool>". Ids are those of the current edit context, as in the app.

export type AccessMode = 'off' | 'read' | 'edit';
export type StandardViewName = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';
export type ZoomMode = 'none' | 'extents' | 'selection';

/** What the handlers need from the app. Everything but model and selection is optional. */
export interface AgentHost {
  model: Model;
  selection: Selection;
  version?: string;
  /** File name, unsaved flag, display units, active tool. */
  info?: () => { fileName: string | null; dirty: boolean; units: string; tool: string | null };
  /** The app's in-app clipboard (shared with Ctrl+C / Ctrl+V). Headless hosts get a private one. */
  clipboard?: { current: ClipboardPayload | null };
  /** Abandons an operation in progress (like pressing Esc) before an agent edit. */
  cancelTool?: () => void;
  view?: {
    screenshot(opts: { view: StandardViewName | 'current'; zoom: ZoomMode; width: number }): Promise<{ base64: string; width: number; height: number }>;
    setView(opts: { view?: StandardViewName; projection?: 'perspective' | 'parallel'; zoom: ZoomMode }): void;
  };
}

export interface ToolResult {
  data?: unknown;
  image?: { base64: string; mime: string };
}

/** A request the agent got wrong: reported as a plain error message, never a crash. */
export class AgentError extends Error {}

type Args = Record<string, unknown>;
type Handler = (host: AgentHost, args: Args, ctx: { mode: AccessMode }) => ToolResult | Promise<ToolResult>;

// ---- Argument helpers ---------------------------------------------------------------------

const AXES: Record<string, Vec3> = { x: Vec3.X, y: Vec3.Y, z: Vec3.Z };

function num(v: unknown, name: string, opts: { min?: number; max?: number; positive?: boolean; optional?: false }): number;
function num(v: unknown, name: string, opts: { min?: number; max?: number; positive?: boolean; optional: true }): number | undefined;
function num(v: unknown, name: string, opts: { min?: number; max?: number; positive?: boolean; optional?: boolean } = {}): number | undefined {
  if (v === undefined && opts.optional) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new AgentError(`${name} must be a number.`);
  if (opts.positive && v <= 0) throw new AgentError(`${name} must be more than 0.`);
  if (opts.min !== undefined && v < opts.min) throw new AgentError(`${name} must be at least ${opts.min}.`);
  if (opts.max !== undefined && v > opts.max) throw new AgentError(`${name} must be at most ${opts.max}.`);
  return v;
}

function int(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new AgentError(`${name} must be an integer id.`);
  return v;
}

function intList(v: unknown, name: string): number[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new AgentError(`${name} must be a list of ids.`);
  if (v.length > 5000) throw new AgentError(`${name}: at most 5000 ids.`);
  return v.map((x, i) => int(x, `${name}[${i}]`));
}

function point(v: unknown, name: string): Vec3 {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e7)) {
    throw new AgentError(`${name} must be [x, y, z] in mm.`);
  }
  return new Vec3(v[0], v[1], v[2]);
}

/** 'x' | 'y' | 'z' | [x, y, z] | { face: id } → unit vector. */
function direction(host: AgentHost, v: unknown, name: string, fallback?: Vec3): Vec3 {
  if (v === undefined && fallback) return fallback;
  if (typeof v === 'string' && AXES[v]) return AXES[v]!;
  if (v && typeof v === 'object' && !Array.isArray(v) && 'face' in v) return face(host, (v as { face: unknown }).face, `${name}.face`).normal;
  const d = point(v, name);
  if (d.length() < 1e-9) throw new AgentError(`${name} must not be zero.`);
  return d.normalize();
}

function bool(v: unknown): boolean {
  return v === true;
}

function oneOf<T extends string>(v: unknown, name: string, options: readonly T[], fallback: T): T {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !options.includes(v as T)) throw new AgentError(`${name} must be one of ${options.join(', ')}.`);
  return v as T;
}

function face(host: AgentHost, id: unknown, name = 'face'): Face {
  const f = host.model.active.faces.get(int(id, name));
  if (!f) throw new AgentError(`There is no face ${String(id)} in the current edit context.`);
  return f;
}

function instance(host: AgentHost, id: unknown, name = 'group'): Instance {
  const i = host.model.active.instances.get(int(id, name));
  if (!i) throw new AgentError(`There is no group/component ${String(id)} in the current edit context.`);
  return i;
}

interface Resolved {
  faces: Face[];
  edges: Edge[];
  instances: Instance[];
  ids: Targets;
}

/** Explicit targets by id (unknown ids are an error), or the selection. */
function targetsArg(host: AgentHost, v: unknown, required = true): Resolved {
  const m = host.model.active;
  let faces: Face[];
  let edges: Edge[];
  let instances: Instance[];
  if (v === undefined) {
    ({ faces, edges, instances } = host.selection);
  } else {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new AgentError('targets must be { faces, edges, groups }.');
    const t = v as Args;
    const missing: string[] = [];
    const look = <T>(list: number[], map: Map<number, T>, kind: string) =>
      list.flatMap((id) => {
        const x = map.get(id);
        if (!x) missing.push(`${kind} ${id}`);
        return x ? [x] : [];
      });
    faces = look(intList(t.faces, 'faces'), m.faces, 'face');
    edges = look(intList(t.edges, 'edges'), m.edges, 'edge');
    instances = look(intList(t.groups, 'groups'), m.instances, 'group');
    if (missing.length) throw new AgentError(`Not found in the current edit context: ${missing.slice(0, 10).join(', ')}.`);
  }
  if (required && faces.length + edges.length + instances.length === 0) {
    throw new AgentError(v === undefined ? 'Nothing is selected: pass targets or select something first.' : 'targets is empty.');
  }
  return { faces, edges, instances, ids: { faceIds: faces.map((f) => f.id), edgeIds: edges.map((e) => e.id), instanceIds: instances.map((i) => i.id) } };
}

// ---- Output helpers -----------------------------------------------------------------------

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const vec = (p: XYZ): [number, number, number] => [r4(p.x), r4(p.y), r4(p.z)];

interface Box {
  min: Vec3;
  max: Vec3;
}

function boxOf(points: Iterable<XYZ>): Box | null {
  let min: Vec3 | null = null;
  let max: Vec3 | null = null;
  for (const p of points) {
    min = min ? new Vec3(Math.min(min.x, p.x), Math.min(min.y, p.y), Math.min(min.z, p.z)) : Vec3.from(p);
    max = max ? new Vec3(Math.max(max.x, p.x), Math.max(max.y, p.y), Math.max(max.z, p.z)) : Vec3.from(p);
  }
  return min && max ? { min, max } : null;
}

const boxJSON = (b: Box | null) => (b ? { min: vec(b.min), max: vec(b.max), size: vec(b.max.sub(b.min)) } : null);

function faceArea(f: Face): number {
  let a = 0;
  for (const [p, q, r] of triangulateFace(f)) a += q.sub(p).cross(r.sub(p)).length() / 2;
  return a;
}

function faceCentroid(f: Face): Vec3 {
  let a = 0;
  let c = Vec3.ZERO;
  for (const [p, q, r] of triangulateFace(f)) {
    const w = q.sub(p).cross(r.sub(p)).length() / 2;
    a += w;
    c = c.add(p.add(q).add(r).scale(w / 3));
  }
  return a > 0 ? c.scale(1 / a) : f.outer[0]!.pos;
}

function defName(model: Model, inst: Instance): string {
  return model.definitions.get(inst.definition)?.name ?? 'Group';
}

function groupJSON(model: Model, inst: Instance) {
  const def = model.definitions.get(inst.definition);
  return {
    id: inst.id,
    name: def?.name ?? 'Group',
    kind: def?.kind ?? 'group',
    definition: inst.definition,
    material: inst.material ?? null,
    ...(inst.name ? { instance_name: inst.name } : {}),
    ...(inst.hidden ? { hidden: true } : {}),
    ...(inst.locked ? { locked: true } : {}),
    bounds: boxJSON(instanceBounds(model, inst)),
  };
}

function editContext(model: Model) {
  const out: { group_id: number; name: string }[] = [];
  let mesh = model.mesh;
  for (const id of model.editPath) {
    const inst = mesh.instances.get(id);
    const def = inst && model.definitions.get(inst.definition);
    if (!def) break;
    out.push({ group_id: id, name: def.name });
    mesh = def.mesh;
  }
  return out;
}

function solidJSON(mesh: Mesh) {
  if (mesh.faces.size === 0) return { watertight: null, volume: null };
  const r = analyzeMesh(mesh);
  return { watertight: isWatertight(r), volume: r4(r.volume) };
}

// ---- Edits --------------------------------------------------------------------------------

/**
 * Runs one model change as an undo step and reports what it did: new ids in the
 * current context, counts, mesh.validate() and watertightness.
 */
function edit<T>(host: AgentHost, tool: string, fn: (mesh: Mesh, model: Model) => T, scope?: 'all', allowLocked = false): { result: T; report: Record<string, unknown> } {
  const model = host.model;
  host.cancelTool?.();
  const m0 = model.active;
  const before = { faces: new Set(m0.faces.keys()), edges: new Set(m0.edges.keys()), groups: new Set(m0.instances.keys()) };
  const version = model.version;
  let result: T;
  try {
    result = model.transact(`Agent: ${tool}`, fn, { ...(scope ? { scope } : {}), ...(allowLocked ? { allowLocked } : {}) });
  } catch (err) {
    if (err instanceof AgentError) throw err;
    if (err instanceof LockedError) throw new AgentError(err.message.replace('Unlock it in the Outliner', 'Unlock it (set_visibility locked: false)'));
    throw new AgentError(`${tool} failed: ${(err as Error).message}`);
  }
  const m = model.active;
  const fresh = (now: Iterable<number>, old: Set<number>) => [...now].filter((id) => !old.has(id));
  const created = { faces: fresh(m.faces.keys(), before.faces), edges: fresh(m.edges.keys(), before.edges), groups: fresh(m.instances.keys(), before.groups) };
  const removed = {
    faces: [...before.faces].filter((id) => !m.faces.has(id)).length,
    edges: [...before.edges].filter((id) => !m.edges.has(id)).length,
    groups: [...before.groups].filter((id) => !m.instances.has(id)).length,
  };
  // Validate everything an operation may have touched.
  const problems = [...m.validate()];
  if (scope === 'all') for (const d of model.definitions.values()) if (d.mesh !== m) problems.push(...d.mesh.validate().map((p) => `${d.name}: ${p}`));
  const cap = (ids: number[]) => (ids.length > 200 ? [...ids.slice(0, 200), -1] : ids);
  const report = {
    changed: model.version !== version,
    undo_name: model.undoName,
    created: { faces: cap(created.faces), edges: cap(created.edges), groups: created.groups },
    removed,
    counts: { faces: m.faces.size, edges: m.edges.size, groups: m.instances.size },
    valid: problems.length === 0,
    ...(problems.length ? { problems: problems.slice(0, 10) } : {}),
    context: { ...solidJSON(m) },
    new_faces: created.faces.slice(0, 50).map((id) => {
      const f = m.faces.get(id)!;
      return { id, normal: vec(f.normal), area: r4(faceArea(f)) };
    }),
    new_groups: created.groups.map((id) => {
      const inst = m.instances.get(id)!;
      return { ...groupJSON(model, inst), ...solidJSON(model.definitions.get(inst.definition)!.mesh) };
    }),
  };
  return { result, report };
}

function done(message: string, report: Record<string, unknown>, extra: Record<string, unknown> = {}): ToolResult {
  return { data: { message: report.changed === false ? `${message} (nothing changed)` : message, ...extra, ...report } };
}

const TOOL_FACING: Record<'xy' | 'xz' | 'yz', Vec3> = { xy: Vec3.Z, xz: Vec3.Y.negate(), yz: Vec3.X };

// ---- Read handlers ------------------------------------------------------------------------

function getStatus(host: AgentHost, _a: Args, ctx: { mode: AccessMode }): ToolResult {
  const info = host.info?.() ?? { fileName: null, dirty: false, units: 'mm', tool: null };
  const m = host.model;
  return {
    data: {
      app: 'ShapeUp3d',
      version: host.version ?? 'dev',
      connected: true,
      access: ctx.mode === 'edit' ? 'read + edit' : 'read only',
      file: info.fileName,
      unsaved: info.dirty,
      display_units: info.units,
      model_units: 'mm',
      edit_context: editContext(m),
      undo: m.undoName,
      redo: m.redoName,
      active_tool: info.tool,
      selected: host.selection.size,
    },
  };
}

function getModelSummary(host: AgentHost, a: Args): ToolResult {
  const model = host.model;
  const maxNodes = num(a.max_nodes, 'max_nodes', { min: 1, max: 500, optional: true }) ?? 200;
  interface Node {
    id: number;
    name: string;
    kind: DefinitionKind;
    definition: number;
    transform: number[];
    mirrored: boolean;
    material: string | null;
    faces: number;
    edges: number;
    watertight: boolean | null;
    volume: number | null;
    bounds: ReturnType<typeof boxJSON>;
    children: Node[];
  }
  const nodes = new Map<string, Node>();
  const pts = new Map<string, XYZ[]>();
  const roots: Node[] = [];
  const total = { vertices: 0, edges: 0, faces: 0 };
  const seen = new Set<Mesh>();
  let truncated = false;
  model.traverse((mesh, toWorld, path) => {
    if (!seen.has(mesh)) {
      seen.add(mesh);
      total.vertices += mesh.vertices.size;
      total.edges += mesh.edges.size;
      total.faces += mesh.faces.size;
    }
    const keys = path.map((_, i) => path.slice(0, i + 1).map((p) => p.id).join('/'));
    const world = [...mesh.vertices.values()].map((v) => toWorld.apply(v.pos));
    for (const k of keys) pts.get(k)?.push(...world);
    if (path.length === 0) return;
    const key = keys[keys.length - 1]!;
    if (nodes.size >= maxNodes) {
      truncated = true;
      return;
    }
    const inst = path[path.length - 1]!;
    const def = model.definitions.get(inst.definition)!;
    const node: Node = {
      id: inst.id,
      name: def.name,
      kind: def.kind,
      definition: def.id,
      transform: inst.transform.toArray().map(r4),
      mirrored: inst.transform.isMirroring(),
      material: inst.material ?? null,
      ...(inst.name ? { instance_name: inst.name } : {}),
      ...(inst.hidden ? { hidden: true } : {}),
      ...(inst.locked ? { locked: true } : {}),
      faces: mesh.faces.size,
      edges: mesh.edges.size,
      ...solidJSON(mesh),
      bounds: null,
      children: [],
    };
    nodes.set(key, node);
    pts.set(key, [...world]);
    const parent = keys.length > 1 ? nodes.get(keys[keys.length - 2]!) : undefined;
    (parent ? parent.children : roots).push(node);
  });
  for (const [k, n] of nodes) n.bounds = boxJSON(boxOf(pts.get(k) ?? []));
  const root = model.mesh;
  return {
    data: {
      units: 'mm',
      edit_context: editContext(model),
      top_level: { vertices: root.vertices.size, edges: root.edges.size, faces: root.faces.size, groups: root.instances.size, ...solidJSON(root) },
      total,
      definitions: model.definitions.size,
      guides: [...root.guides.values()].length + [...model.definitions.values()].reduce((n, d) => n + d.mesh.guides.size, 0),
      bounds: boxJSON(boxOf(allWorldPoints(model))),
      materials: materialUsage(model),
      groups: roots,
      ...(truncated ? { truncated: true, note: `Only the first ${maxNodes} groups are listed; raise max_nodes (up to 500).` } : {}),
    },
  };
}

function allWorldPoints(model: Model): Vec3[] {
  const out: Vec3[] = [];
  model.traverse((mesh, t) => {
    for (const v of mesh.vertices.values()) out.push(t.apply(v.pos));
  });
  return out;
}

function getSelection(host: AgentHost, a: Args): ToolResult {
  const max = num(a.max_items, 'max_items', { min: 1, max: 2000, optional: true }) ?? 200;
  const { faces, edges, instances } = host.selection;
  const pts: XYZ[] = [];
  for (const f of faces) for (const v of f.outer) pts.push(v.pos);
  for (const e of edges) pts.push(e.v0.pos, e.v1.pos);
  for (const i of instances) {
    const b = instanceBounds(host.model, i);
    if (b) pts.push(b.min, b.max);
  }
  return {
    data: {
      counts: { faces: faces.length, edges: edges.length, groups: instances.length },
      edit_context: editContext(host.model),
      bounds: boxJSON(boxOf(pts)),
      faces: faces.slice(0, max).map((f) => ({
        id: f.id,
        area: r4(faceArea(f)),
        normal: vec(f.normal),
        centroid: vec(faceCentroid(f)),
        vertices: f.outer.length,
        holes: f.holes.length,
        material: f.material,
      })),
      edges: edges.slice(0, max).map((e) => ({ id: e.id, length: r4(e.length), from: vec(e.v0.pos), to: vec(e.v1.pos), faces: e.faces.size, ...(e.curve ? { curve: e.curve } : {}) })),
      groups: instances.slice(0, max).map((i) => {
        const def = host.model.definitions.get(i.definition);
        return { ...groupJSON(host.model, i), ...(def ? solidJSON(def.mesh) : {}) };
      }),
      ...(faces.length > max || edges.length > max || instances.length > max ? { truncated: true } : {}),
    },
  };
}

function getGeometry(host: AgentHost, a: Args): ToolResult {
  const model = host.model;
  let mesh = model.active;
  let toWorld = Transform.IDENTITY;
  let group: number | null = null;
  // The colour unpainted faces of this mesh show (the innermost painted group around them).
  let inherited = contextMaterial(model);
  if (a.group_id !== undefined) {
    const inst = instance(host, a.group_id, 'group_id');
    const def = model.definitions.get(inst.definition);
    if (!def) throw new AgentError('That group has no definition.');
    mesh = def.mesh;
    toWorld = def.frame ? inst.transform.multiply(def.frame.inverse()) : inst.transform;
    group = inst.id;
    inherited = inst.material ?? inherited;
  }
  const offset = num(a.offset, 'offset', { min: 0, optional: true }) ?? 0;
  const limit = num(a.limit, 'limit', { min: 1, max: 2000, optional: true }) ?? 500;
  const faces = [...mesh.faces.values()].sort((x, y) => x.id - y.id);
  const page = faces.slice(offset, offset + limit);
  const used = new Map<number, Vec3>();
  const out = page.map((f) => ({
    id: f.id,
    normal: vec(toWorld.applyDir(f.normal).normalize()),
    material: f.material,
    loops: f.loops.map((loop) =>
      loop.map((v) => {
        used.set(v.id, v.pos);
        return v.id;
      }),
    ),
  }));
  let loose: [number, number, number][] = [];
  if (a.loose_edges !== false && offset === 0) {
    loose = [...mesh.edges.values()].filter((e) => e.faces.size === 0).slice(0, 5000).map((e) => [e.id, e.v0.id, e.v1.id]);
    for (const e of mesh.edges.values()) {
      if (e.faces.size) continue;
      used.set(e.v0.id, e.v0.pos);
      used.set(e.v1.id, e.v1.pos);
    }
  }
  const truncated = offset + limit < faces.length;
  return {
    data: {
      units: 'mm',
      group_id: group,
      total_faces: faces.length,
      total_vertices: mesh.vertices.size,
      offset,
      inherited_material: inherited,
      faces: out,
      vertices: [...used].sort((x, y) => x[0] - y[0]).map(([id, p]) => [id, ...vec(toWorld.apply(p))]),
      vertex_format: '[id, x, y, z] in world mm',
      loose_edges: loose,
      truncated,
      ...(truncated ? { next_offset: offset + limit } : {}),
    },
  };
}

type Thing = { kind: 'point'; p: Vec3 } | { kind: 'edge'; a: Vec3; b: Vec3; id: number } | { kind: 'face'; f: Face };

function thing(host: AgentHost, v: unknown, name: string): Thing {
  if (!v || typeof v !== 'object') throw new AgentError(`${name} must be { point } | { vertex } | { edge } | { face }.`);
  const o = v as Args;
  const m = host.model.active;
  if (o.point !== undefined) return { kind: 'point', p: point(o.point, `${name}.point`) };
  if (o.vertex !== undefined) {
    const vx = m.vertices.get(int(o.vertex, `${name}.vertex`));
    if (!vx) throw new AgentError(`There is no vertex ${String(o.vertex)}.`);
    return { kind: 'point', p: vx.pos };
  }
  if (o.edge !== undefined) {
    const e = m.edges.get(int(o.edge, `${name}.edge`));
    if (!e) throw new AgentError(`There is no edge ${String(o.edge)}.`);
    return { kind: 'edge', a: e.v0.pos, b: e.v1.pos, id: e.id };
  }
  if (o.face !== undefined) return { kind: 'face', f: face(host, o.face, `${name}.face`) };
  throw new AgentError(`${name} must be { point } | { vertex } | { edge } | { face }.`);
}

const deg = (rad: number) => r4((rad * 180) / Math.PI);
const angleBetween = (u: Vec3, v: Vec3) => Math.acos(Math.max(-1, Math.min(1, u.normalize().dot(v.normalize()))));

function measureThings(x: Thing, y: Thing): Record<string, unknown> {
  if (y.kind === 'point' && x.kind !== 'point') return measureThings(y, x);
  if (x.kind === 'face' && y.kind === 'edge') return measureThings(y, x);
  if (x.kind === 'point') {
    if (y.kind === 'point') return { distance: r4(x.p.distanceTo(y.p)), from: vec(x.p), to: vec(y.p), delta: vec(y.p.sub(x.p)) };
    if (y.kind === 'edge') {
      const c = closestPointOnSegment(x.p, y.a, y.b).point;
      return { distance: r4(x.p.distanceTo(c)), from: vec(x.p), to: vec(c) };
    }
    const d = y.f.plane.signedDistance(x.p);
    const foot = y.f.plane.projectPoint(x.p);
    return { distance: r4(Math.abs(d)), signed_distance: r4(d), from: vec(x.p), to: vec(foot), foot_inside_face: faceContainsPoint(y.f, foot) };
  }
  if (x.kind === 'edge') {
    const dx = x.b.sub(x.a);
    if (y.kind === 'edge') {
      const c = closestSegmentSegment(x.a, x.b, y.a, y.b);
      const ang = angleBetween(dx, y.b.sub(y.a));
      return { distance: r4(c.distance), from: vec(c.p), to: vec(c.q), angle: deg(Math.min(ang, Math.PI - ang)), parallel: Math.sin(ang) < 1e-6 };
    }
    if (y.kind === 'face') {
      const da = y.f.plane.signedDistance(x.a);
      const db = y.f.plane.signedDistance(x.b);
      const ang = Math.PI / 2 - angleBetween(dx, y.f.normal);
      const crosses = da * db <= 0;
      return { distance_to_plane: crosses ? 0 : r4(Math.min(Math.abs(da), Math.abs(db))), angle_to_face: deg(Math.abs(ang)), parallel: Math.abs(ang) < 1e-6 };
    }
  }
  if (x.kind === 'face' && y.kind === 'face') {
    const ang = angleBetween(x.f.normal, y.f.normal);
    const parallel = Math.sin(ang) < 1e-6;
    return {
      angle_between_normals: deg(ang),
      parallel,
      ...(parallel ? { distance_between_planes: r4(Math.abs(y.f.plane.signedDistance(x.f.outer[0]!.pos))) } : {}),
    };
  }
  throw new AgentError("Can't measure those.");
}

function measure(host: AgentHost, a: Args): ToolResult {
  if (a.a !== undefined || a.b !== undefined) {
    if (a.a === undefined || a.b === undefined) throw new AgentError('Give both a and b, or neither (to use the selection).');
    return { data: { units: 'mm, degrees', ...measureThings(thing(host, a.a, 'a'), thing(host, a.b, 'b')) } };
  }
  const { faces, edges } = host.selection;
  const things: Thing[] = [...edges.map((e): Thing => ({ kind: 'edge', a: e.v0.pos, b: e.v1.pos, id: e.id })), ...faces.map((f): Thing => ({ kind: 'face', f }))];
  if (things.length === 1) {
    const t = things[0]!;
    return { data: t.kind === 'edge' ? { edge: t.id, length: r4(t.a.distanceTo(t.b)) } : t.kind === 'face' ? { face: t.f.id, area: r4(faceArea(t.f)) } : {} };
  }
  if (things.length !== 2) throw new AgentError(`Select exactly two faces/edges (now ${things.length}), or pass a and b.`);
  return { data: { units: 'mm, degrees', ...measureThings(things[0]!, things[1]!) } };
}

async function screenshot(host: AgentHost, a: Args): Promise<ToolResult> {
  if (!host.view) throw new AgentError('Screenshots need the app window.');
  const view = oneOf(a.view, 'view', ['current', 'iso', 'top', 'bottom', 'front', 'back', 'left', 'right'] as const, 'current');
  const zoom = oneOf(a.zoom, 'zoom', ['none', 'extents', 'selection'] as const, view === 'current' ? 'none' : 'extents');
  const width = Math.round(num(a.width, 'width', { min: 64, max: 1280, optional: true }) ?? 1024);
  const shot = await host.view.screenshot({ view, zoom, width });
  return { data: { width: shot.width, height: shot.height, view, zoom }, image: { base64: shot.base64, mime: 'image/png' } };
}

function printability(host: AgentHost, a: Args): ToolResult {
  const model = host.model;
  const checks = Array.isArray(a.checks) ? a.checks : [];
  const parts = analyzeModel(model).map((p) => ({
    name: p.name,
    part: p.meshId,
    watertight: isWatertight(p),
    open_edges: p.openEdges.length,
    tangled_edges: p.tangledEdges.length,
    reversed_edges: p.reversedEdges.length,
    volume: r4(p.volume),
  }));
  const tris = modelTriangles(model);
  const data: Record<string, unknown> = {
    units: 'mm, mm³',
    triangles: tris.length,
    bounds: boxJSON(boxOf(tris.flat())),
    all_watertight: parts.length > 0 && parts.every((p) => p.watertight),
    parts,
  };
  if (checks.includes('wall') && tris.length) {
    const threshold = num(a.wall_threshold, 'wall_threshold', { min: 0.1, max: 50, optional: true }) ?? DEFAULT_WALL_THRESHOLD;
    const w = wallThickness(tris, threshold);
    data.wall = {
      threshold,
      thinnest: Number.isFinite(w.thinnest) ? r4(w.thinnest) : null,
      at: w.from ? vec(w.from) : null,
      thin_area: r4(w.thinArea),
      total_area: r4(w.totalArea),
      ok: w.thinArea === 0,
    };
  }
  if (checks.includes('overhang') && tris.length) {
    const angle = num(a.overhang_angle, 'overhang_angle', { min: 1, max: 89, optional: true }) ?? DEFAULT_OVERHANG_ANGLE;
    data.overhang = {
      angle,
      orientations: rankOrientations(tris, angle).map((o) => ({ up: o.label, support_area: r4(o.overhangArea), bed_area: r4(o.bedArea), bed_faces: o.bedFaces })),
      note: 'Best first: least area needing support.',
    };
  }
  return { data };
}

/** Binary STL as base64 (chunked: String.fromCharCode can't take megabytes at once). */
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Largest STL an agent can save (binary bytes; ~300k triangles). */
const MAX_STL_BYTES = 16 * 1024 * 1024;

function exportStl(host: AgentHost, a: Args): ToolResult {
  const only = bool(a.selection_only)
    ? { faceIds: new Set(host.selection.faces.map((f) => f.id)), instanceIds: new Set(host.selection.instances.map((i) => i.id)) }
    : undefined;
  if (only && only.faceIds.size + only.instanceIds.size === 0) throw new AgentError('selection_only: select faces or groups first.');
  const tris: Triangle[] = modelTriangles(host.model, only);
  if (tris.length === 0) throw new AgentError('Nothing to export: there are no faces.');
  let volume = 0;
  for (const [p, q, r] of tris) volume += p.dot(q.cross(r)) / 6;
  const parts = analyzeModel(host.model);
  const data: Record<string, unknown> = {
    triangles: tris.length,
    bounds: boxJSON(boxOf(tris.flat())),
    volume: r4(volume),
    units: 'mm',
    parts: parts.map((p) => ({ name: p.name, watertight: isWatertight(p) })),
    printable: parts.every(isWatertight),
  };
  if (bool(a.save)) {
    const bin = writeBinarySTL(tris);
    if (bin.byteLength > MAX_STL_BYTES) throw new AgentError(`The STL would be ${(bin.byteLength / 1e6).toFixed(1)} MB; agents can save up to 16 MB.`);
    data.stl_base64 = toBase64(bin);
    data.bytes = bin.byteLength;
  }
  return { data };
}

// ---- Edit handlers ------------------------------------------------------------------------

function select(host: AgentHost, a: Args): ToolResult {
  const mode = oneOf(a.mode, 'mode', ['set', 'add', 'remove', 'all', 'none'] as const, 'set');
  const s = host.selection;
  const m = host.model.active;
  if (mode === 'none') s.clear();
  else if (mode === 'all') s.set([...m.faces.values(), ...[...m.edges.values()].filter((e) => !e.hidden), ...[...m.instances.values()].filter((i) => !i.hidden)]);
  else {
    const t = targetsArg(host, { faces: a.faces, edges: a.edges, groups: a.groups }, mode === 'set' ? false : true);
    const items = [...t.faces, ...t.edges, ...t.instances];
    if (mode === 'set') s.set(items);
    else if (mode === 'add') s.add(items);
    else s.remove(items);
  }
  return { data: { message: `Selection: ${s.faces.length} faces, ${s.edges.length} edges, ${s.instances.length} groups.`, counts: { faces: s.faces.length, edges: s.edges.length, groups: s.instances.length } } };
}

function editContextTool(host: AgentHost, a: Args): ToolResult {
  const action = oneOf(a.action, 'action', ['enter', 'exit', 'top'] as const, 'enter');
  const model = host.model;
  host.cancelTool?.();
  if (action === 'enter') {
    const inst = instance(host, a.group_id, 'group_id');
    if (inst.locked) throw new AgentError(`${defName(model, inst)} is locked; unlock it first (set_visibility locked: false).`);
    model.enter(inst.id);
  } else if (action === 'exit') {
    if (!model.exit()) throw new AgentError('Already at the top level.');
  } else model.exitAll();
  const m = model.active;
  return { data: { message: action === 'enter' ? 'Opened the group.' : 'Closed.', edit_context: editContext(model), counts: { faces: m.faces.size, edges: m.edges.size, groups: m.instances.size } } };
}

function drawRectangle(host: AgentHost, a: Args): ToolResult {
  let c = point(a.corner, 'corner');
  const w = num(a.width, 'width', {});
  const h = num(a.height, 'height', {});
  if (Math.abs(w) <= TOL || Math.abs(h) <= TOL) throw new AgentError('width and height must not be 0.');
  let u: Vec3;
  let v: Vec3;
  let facing: Vec3;
  const p = a.plane ?? 'xy';
  if (p === 'xy' || p === 'xz' || p === 'yz') {
    [u, v] = p === 'xy' ? [Vec3.X, Vec3.Y] : p === 'xz' ? [Vec3.X, Vec3.Z] : [Vec3.Y, Vec3.Z];
    facing = TOOL_FACING[p];
  } else if (p && typeof p === 'object' && 'face' in p) {
    const f = face(host, (p as Args).face, 'plane.face');
    c = f.plane.projectPoint(c);
    let longest = f.outer[0]!;
    let len = 0;
    for (let i = 0; i < f.outer.length; i++) {
      const d = f.outer[(i + 1) % f.outer.length]!.pos.distanceTo(f.outer[i]!.pos);
      if (d > len) [len, longest] = [d, f.outer[i]!];
    }
    const next = f.outer[(f.outer.indexOf(longest) + 1) % f.outer.length]!;
    u = next.pos.sub(longest.pos).normalize();
    v = f.normal.cross(u).normalize();
    facing = f.normal;
  } else throw new AgentError("plane must be 'xy', 'xz', 'yz' or { face: id }.");
  const pts = [c, c.addScaled(u, w), c.addScaled(u, w).addScaled(v, h), c.addScaled(v, h)];
  const { result, report } = edit(host, 'draw_rectangle', (m) => drawPolyline(m, pts, true, { facing }));
  return done(result.facesChanged ? 'Drew a rectangle (it made a face).' : 'Drew a rectangle.', report);
}

function drawCircle(host: AgentHost, a: Args): ToolResult {
  const center = point(a.center, 'center');
  const radius = num(a.radius, 'radius', { positive: true, max: 1e6 });
  const normal = direction(host, a.normal, 'normal', Vec3.Z);
  const polygon = bool(a.polygon);
  const segments = Math.round(num(a.segments, 'segments', { min: 3, max: 360, optional: true }) ?? (polygon ? 6 : 24));
  const pts = circlePoints(center, normal, radius, segments);
  const kind = polygon ? 'polygon' : 'circle';
  const { report } = edit(host, 'draw_circle', (m) => drawCurve(m, pts, true, { kind, center, normal, radius }, { facing: normal }));
  return done(`Drew a ${kind} of radius ${r4(radius)} mm with ${segments} segments.`, report);
}

function drawLine(host: AgentHost, a: Args): ToolResult {
  if (!Array.isArray(a.points) || a.points.length < 2 || a.points.length > 1000) throw new AgentError('points must be a list of 2 to 1000 [x, y, z].');
  const pts = a.points.map((p, i) => point(p, `points[${i}]`));
  const closed = bool(a.closed);
  const { result, report } = edit(host, 'draw_line', (m) => drawPolyline(m, pts, closed, { facing: Vec3.Z }));
  return done(`Drew ${pts.length - (closed ? 0 : 1)} segment(s)${result.facesChanged ? '; faces changed' : ''}.`, report);
}

function drawArc(host: AgentHost, a: Args): ToolResult {
  const segments = Math.round(num(a.segments, 'segments', { min: 2, max: 360, optional: true }) ?? 12);
  let arc;
  if (a.center !== undefined) {
    const center = point(a.center, 'center');
    const start = point(a.start, 'start');
    const angle = num(a.angle, 'angle', { min: -360, max: 360 });
    if (Math.abs(angle) < 1e-6) throw new AgentError('angle must not be 0.');
    arc = arcAround(center, start, direction(host, a.normal, 'normal', Vec3.Z), (angle * Math.PI) / 180);
    if (arc.radius <= TOL) throw new AgentError('start must not be at the center.');
  } else {
    arc = arcThroughPoints(point(a.start, 'start'), point(a.mid, 'mid'), point(a.end, 'end'));
    if (!arc) throw new AgentError('start, mid and end are (nearly) in a line: no arc goes through them.');
  }
  const pts = arcPoints(arc, segments);
  const info = { kind: 'arc' as const, center: arc.center, normal: arc.axis, radius: arc.radius };
  const { report } = edit(host, 'draw_arc', (m) => drawCurve(m, pts, false, info, { facing: arc.axis }));
  return done(`Drew an arc of radius ${r4(arc.radius)} mm, ${deg(arc.sweep)}°.`, report, { center: vec(arc.center), radius: r4(arc.radius) });
}

function pushPullTool(host: AgentHost, a: Args): ToolResult {
  const f = face(host, a.face);
  const id = f.id;
  const distance = num(a.distance, 'distance', { min: -1e6, max: 1e6 });
  if (Math.abs(distance) <= TOL) throw new AgentError('distance must not be 0.');
  const keepBase = bool(a.keep_base);
  const { result, report } = edit(host, 'push_pull', (m) => {
    const g = m.faces.get(id);
    return g ? pushPull(m, g, distance, { keepBase }) : false;
  });
  if (!result) throw new AgentError("Can't push/pull that far: it would collapse the geometry.");
  return done(`Pushed/pulled face ${id} by ${r4(distance)} mm.`, report);
}

function move(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  // Either a vector, or a from point on the targets and the to point it lands on (align).
  const align = a.from !== undefined || a.to !== undefined;
  if (align && a.vector !== undefined) throw new AgentError('Give either vector, or from and to, not both.');
  if (align && (a.from === undefined || a.to === undefined)) throw new AgentError('from and to go together: the targets move by to − from.');
  if (!align && a.vector === undefined) throw new AgentError('Give vector [x, y, z], or from and to points.');
  const ends = align ? { from: point(a.from, 'from'), to: point(a.to, 'to') } : null;
  const v = ends ? ends.to.sub(ends.from) : point(a.vector, 'vector');
  const copy = bool(a.copy);
  const { report } = edit(host, 'move', (m, model) => transformTargets(model, m, t.ids, Transform.translation(v), copy));
  const how = ends ? ` (from [${vec(ends.from).join(', ')}] to [${vec(ends.to).join(', ')}])` : '';
  return done(`${copy ? 'Copied' : 'Moved'} by [${vec(v).join(', ')}] mm${how}.`, report);
}

function rotate(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const center = point(a.center, 'center');
  const axis = direction(host, a.axis, 'axis');
  const angle = num(a.angle, 'angle', { min: -3600, max: 3600 });
  const copy = bool(a.copy);
  const { report } = edit(host, 'rotate', (m, model) => transformTargets(model, m, t.ids, Transform.rotation(center, axis, (angle * Math.PI) / 180), copy));
  return done(`${copy ? 'Copied and rotated' : 'Rotated'} by ${r4(angle)}°.`, report);
}

function scale(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const anchor = point(a.anchor, 'anchor');
  const f = typeof a.factor === 'number' ? new Vec3(a.factor, a.factor, a.factor) : point(a.factor, 'factor');
  if ([f.x, f.y, f.z].some((x) => Math.abs(x) < 1e-6 || Math.abs(x) > 1e6)) throw new AgentError('Scale factors must not be 0.');
  const { report } = edit(host, 'scale', (m, model) => transformTargets(model, m, t.ids, Transform.scaling(anchor, f), false));
  return done(`Scaled by [${vec(f).join(', ')}].`, report);
}

function mirror(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const p = point(a.point, 'point');
  const n = direction(host, a.normal, 'normal');
  const copy = bool(a.copy);
  const { report } = edit(host, 'mirror', (m, model) => {
    const items = { faces: t.ids.faceIds.map((id) => m.faces.get(id)!), edges: t.ids.edgeIds.map((id) => m.edges.get(id)!), instances: t.ids.instanceIds.map((id) => m.instances.get(id)!) };
    mirrorItems(model, m, items, p, n, copy);
  });
  return done(copy ? 'Made a mirrored copy.' : 'Mirrored.', report);
}

function flip(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const axis = oneOf(a.axis, 'axis', ['x', 'y', 'z'] as const, 'x');
  const frame = oneOf(a.frame, 'frame', ['world', 'own'] as const, 'world');
  if (frame === 'own' && t.instances.length === 0) throw new AgentError("frame 'own' needs a group or component.");
  const { report } = edit(host, 'flip', (m, model) => flipAlong(model, m, { faces: t.faces, edges: t.edges, instances: t.instances }, axis, frame));
  return done(`Flipped along ${axis}.`, report);
}

function makeGroupTool(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const kind = oneOf(a.kind, 'kind', ['group', 'component'] as const, 'group');
  const name = typeof a.name === 'string' ? a.name.trim().slice(0, 80) : '';
  const { result, report } = edit(host, 'make_group', (m, model) => {
    const inst = makeGroup(model, m, t.faces, t.edges, t.instances, kind);
    if (inst && name) model.definitions.get(inst.definition)!.name = name;
    return inst;
  });
  if (!result) throw new AgentError('Nothing to group.');
  host.selection.set([result]);
  return done(`Made ${kind} ${result.id} (${defName(host.model, result)}).`, report, { group_id: result.id });
}

function explodeTool(host: AgentHost, a: Args): ToolResult {
  const ids = intList(a.groups, 'groups');
  if (!ids.length) throw new AgentError('groups is empty.');
  ids.forEach((id) => instance(host, id));
  const { report } = edit(host, 'explode', (m, model) => {
    for (const id of ids) explode(model, m, m.instances.get(id)!);
  });
  host.selection.clear();
  return done(`Exploded ${ids.length} group(s).`, report);
}

async function booleanTool(host: AgentHost, a: Args): Promise<ToolResult> {
  const opArg = oneOf(a.op, 'op', ['union', 'subtract', 'intersect', 'trim', 'split', 'outer_shell'] as const, 'union');
  const op: SolidOp = opArg === 'outer_shell' ? 'outerShell' : opArg;
  const ids = intList(a.groups, 'groups');
  const insts = ids.map((id) => instance(host, id));
  const name = SOLID_NAMES[op];
  if (insts.length < MIN_BODIES[op]) throw new AgentError(`${name} needs ${MIN_BODIES[op] === 1 ? 'a group' : 'two or more groups'}.`);
  const problems = checkBodies(host.model, insts);
  if (problems.length) throw new AgentError(`${name} only works on closed solids: ${problems.map((p) => p.message).join(' ')}`);
  const api = await loadManifold();
  // The model may have changed while the engine loaded.
  const now = ids.map((id) => instance(host, id));
  const keepOriginals = bool(a.keep_originals);
  const { result, report } = edit(host, 'boolean', (m, model) => solidOperation(api, model, m, op, now, { keepOriginals }), 'all');
  if (result.instances.length === 0) throw new AgentError(`${name}: the result is empty. Nothing was changed.`);
  host.selection.set(result.instances);
  return done(`${name}: ${result.instances.length} result group(s), ${r4(result.volume)} mm³.`, report, { result_groups: result.instances.map((i) => i.id), volume: r4(result.volume) });
}

async function filletTool(host: AgentHost, a: Args): Promise<ToolResult> {
  const kind = oneOf(a.kind, 'kind', ['fillet', 'chamfer'] as const, 'fillet');
  const size = num(a.size, 'size', { positive: true, max: 1e4 });
  const segments = Math.round(num(a.segments, 'segments', { min: 1, max: 64, optional: true }) ?? DEFAULT_FILLET_SEGMENTS);
  const model = host.model;
  const m = model.active;
  let target: EdgeTarget;
  if (a.group !== undefined) {
    const inst = instance(host, a.group, 'group');
    const def = model.definitions.get(inst.definition)!;
    target = { definitionId: def.id, edgeIds: sharpEdges(def.mesh).map((e) => e.id) };
  } else {
    const t = targetsArg(host, { edges: a.edges, faces: a.faces }, false);
    const edges = edgesFromSelection(m, t.faces, t.edges);
    target = { definitionId: null, edgeIds: edges.map((e) => e.id) };
  }
  if (target.edgeIds.length === 0) throw new AgentError('No edges to treat: pass edges, faces or group.');
  const api = await loadManifold();
  const { result, report } = edit(host, 'fillet', (_m, mdl) => treatTargets(api, mdl, [target], { kind, size, segments }), target.definitionId !== null ? 'all' : undefined);
  host.selection.clear();
  return done(`${kind === 'fillet' ? 'Rounded' : 'Bevelled'} ${result.edges} edge(s) by ${r4(size)} mm.`, report, { volume_change: r4(result.volumeChange) });
}

async function followMeTool(host: AgentHost, a: Args): Promise<ToolResult> {
  const profile = face(host, a.profile_face, 'profile_face');
  let path: FollowMePath;
  if (a.path_edges !== undefined) {
    const ids = intList(a.path_edges, 'path_edges');
    ids.forEach((id) => {
      if (!host.model.active.edges.has(id)) throw new AgentError(`There is no edge ${id}.`);
    });
    if (!ids.length) throw new AgentError('path_edges is empty.');
    path = { kind: 'edges', edgeIds: ids };
  } else if (a.path_face !== undefined) {
    path = { kind: 'face', faceId: face(host, a.path_face, 'path_face').id };
  } else if (a.axis && typeof a.axis === 'object') {
    const ax = a.axis as Args;
    const angle = num(ax.angle, 'axis.angle', { min: -360, max: 360, optional: true }) ?? 360;
    const segments = Math.round(num(ax.segments, 'axis.segments', { min: 3, max: 360, optional: true }) ?? 24);
    path = { kind: 'axis', point: point(ax.point, 'axis.point'), dir: direction(host, ax.dir, 'axis.dir'), angle: (angle * Math.PI) / 180, segments };
  } else throw new AgentError('Give path_edges, path_face or axis.');
  const mode = oneOf(a.mode, 'mode', ['auto', 'add', 'cut'] as const, 'auto') as FollowMeMode;
  const api = await loadManifold();
  const id = profile.id;
  const { result, report } = edit(host, 'follow_me', (m) => followMe(api, m, id, path, mode));
  return done(`Follow Me ${result.action} a sweep of ${r4(result.sweepVolume)} mm³.`, report);
}

async function threadTool(host: AgentHost, a: Args): Promise<ToolResult> {
  const explicit = a.faces !== undefined || a.edges !== undefined;
  const t = explicit ? targetsArg(host, { faces: a.faces, edges: a.edges }, false) : { faces: host.selection.faces, edges: host.selection.edges };
  const faceIds = t.faces.map((f) => f.id);
  const edgeIds = t.edges.map((e) => e.id);
  const pick = (m: Mesh) =>
    resolveWall(
      m,
      faceIds.map((id) => m.faces.get(id)!).filter(Boolean),
      edgeIds.map((id) => m.edges.get(id)!).filter(Boolean),
    );
  let found: ReturnType<typeof resolveWall>;
  try {
    found = pick(host.model.active);
  } catch (err) {
    throw new AgentError((err as Error).message);
  }
  let nominal: number;
  let pitch: number;
  if (a.size !== undefined) {
    if (typeof a.size !== 'string') throw new AgentError("size must be a string like 'M10' or 'M10x1.25'.");
    const s = parseThreadSize(a.size);
    if (s === null) throw new AgentError(`size "${a.size}" is not a thread size: use 'M10', 'M10x1.25' or diameter x pitch like '7x1'.`);
    if (typeof s === 'string') throw new AgentError(s);
    ({ nominal, pitch } = s);
  } else {
    nominal = num(a.diameter, 'diameter', { positive: true, max: 1000, optional: true }) ?? suggestNominal(found.wall);
    const p = num(a.pitch, 'pitch', { positive: true, max: 50, optional: true }) ?? COARSE_PITCH[nominal];
    if (p === undefined) throw new AgentError(`There is no standard coarse pitch for M${nominal}: pass pitch.`);
    pitch = p;
  }
  const startArg = oneOf(a.start, 'start', ['auto', 'top', 'bottom'] as const, 'auto');
  const opts = {
    nominal,
    pitch,
    hand: oneOf(a.hand, 'hand', ['right', 'left'] as const, 'right'),
    clearance: num(a.clearance, 'clearance', { min: 0, max: 2, optional: true }) ?? DEFAULT_CLEARANCE,
    length: num(a.length, 'length', { positive: true, max: 1e4, optional: true }),
    start: startArg === 'top' ? ('max' as const) : startArg === 'bottom' ? ('min' as const) : found.end,
    chamferStart: num(a.chamfer, 'chamfer', { min: 0, max: 100, optional: true }) ?? 0,
    chamferEnd: num(a.chamfer_end, 'chamfer_end', { min: 0, max: 100, optional: true }) ?? 0,
    runout: num(a.runout, 'runout', { min: 0, max: 1e3, optional: true }) ?? 0,
    segments: Math.round(num(a.segments, 'segments', { min: 12, max: 96, optional: true }) ?? DEFAULT_SEGMENTS),
  };
  const label = threadLabel(nominal, pitch);
  try {
    planThread(found.wall, opts);
  } catch (err) {
    throw new AgentError((err as Error).message);
  }
  const api = await loadManifold();
  // Picked again inside the transaction: the model may have changed while the engine loaded.
  const { result, report } = edit(host, `Thread ${label}`, (m) => addThread(api, m, pick(m).wall, opts));
  host.selection.clear();
  return done(`${describeThread(result)}.`, report, {
    thread: {
      label: result.label,
      kind: result.kind,
      hand: result.hand,
      clearance: r4(result.clearance),
      major: r4(result.major),
      minor: r4(result.minor),
      length: r4(result.length),
      turns: r4(result.turns),
      triangles: result.triangles,
    },
    volume_change: r4(result.volumeChange),
  });
}

function erase(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const { report } = edit(host, 'erase', (m) => {
    eraseFaces(m, t.ids.faceIds.map((id) => m.faces.get(id)).filter((f): f is Face => !!f));
    eraseEdges(m, t.ids.edgeIds.map((id) => m.edges.get(id)).filter((e): e is Edge => !!e));
    for (const id of t.ids.instanceIds) m.instances.delete(id);
  });
  return done('Erased.', report);
}

// ---- Clipboard ------------------------------------------------------------------------------

const privateClipboards = new WeakMap<AgentHost, { current: ClipboardPayload | null }>();

function clipboardOf(host: AgentHost): { current: ClipboardPayload | null } {
  if (host.clipboard) return host.clipboard;
  let c = privateClipboards.get(host);
  if (!c) privateClipboards.set(host, (c = { current: null }));
  return c;
}

function clipboardInfo(p: ClipboardPayload): Record<string, unknown> {
  const anchor = payloadAnchor(p);
  return {
    clipboard: describePayload(p),
    clipboard_corner: vec(anchor),
    clipboard_counts: { faces: p.geometry.faces.length, edges: p.geometry.edges.length, groups: (p.geometry.instances ?? []).length, definitions: p.definitions.length },
  };
}

function copyToClipboard(host: AgentHost, a: Args): ClipboardPayload {
  const t = targetsArg(host, a.targets);
  host.cancelTool?.();
  const p = buildPayload(host.model, t, host.model.documentId);
  if (!p) throw new AgentError('Nothing to copy: hidden groups and components are left out.');
  return p;
}

function copySelection(host: AgentHost, a: Args): ToolResult {
  const p = copyToClipboard(host, a);
  clipboardOf(host).current = p;
  return { data: { message: `Copied ${describePayload(p)} to the app's clipboard (not an undo step).`, ...clipboardInfo(p) } };
}

function cutSelection(host: AgentHost, a: Args): ToolResult {
  const t = targetsArg(host, a.targets);
  const p = copyToClipboard(host, a);
  const { report } = edit(host, 'cut_selection', (m) => eraseItems(m, t));
  clipboardOf(host).current = p;
  host.selection.clear();
  return done(`Cut ${describePayload(p)} to the app's clipboard.`, report, clipboardInfo(p));
}

function pasteTool(host: AgentHost, a: Args): ToolResult {
  const p = clipboardOf(host).current;
  if (!p) throw new AgentError("The app's clipboard is empty: copy_selection first.");
  if (a.offset !== undefined && a.at !== undefined) throw new AgentError('Give offset or at, not both.');
  const unique = bool(a.unique);
  const shift = a.at !== undefined ? point(a.at, 'at').sub(payloadAnchor(p)) : a.offset !== undefined ? point(a.offset, 'offset') : Vec3.ZERO;
  const opts = { source: host.model.documentId, unique };
  const refused = checkPaste(host.model, p, opts);
  if (refused) throw new AgentError(refused);
  const { result, report } = edit(host, 'paste', (m, model) => pastePayload(model, m, p, Transform.translation(shift), opts));
  const m = host.model.active;
  host.selection.set([
    ...result.faceIds.flatMap((id) => m.faces.get(id) ?? []),
    ...result.edgeIds.flatMap((id) => m.edges.get(id) ?? []),
    ...result.instanceIds.flatMap((id) => m.instances.get(id) ?? []),
  ]);
  return done(`Pasted ${describePayload(p)}${unique ? ' as unique' : ''}, moved by [${vec(shift).join(', ')}] mm; it is now the selection.`, report, {
    pasted: { faces: result.faceIds.length, edges: result.edgeIds.length, groups: result.instanceIds },
  });
}

function listPalette(): ToolResult {
  return {
    data: {
      colours: PALETTE.map((c) => ({ id: c.id, name: c.name, hex: c.hex })),
      finishes: FINISHES,
      material_ids: 'A material id is the colour id for matte ("red") or "<colour id>:satin" ("red:satin"). null means no material (the default look).',
      rules:
        "A face's own material wins; else the innermost painted group/component around it; else the default. Painting a group/component from outside colours the instance (copies can differ); painting faces inside a component colours every copy. Edges have no colour.",
    },
  };
}

function paint(host: AgentHost, a: Args): ToolResult {
  if (typeof a.color !== 'string' || !a.color.trim()) throw new AgentError('color must be a colour name or id, e.g. "red", "Sky Blue" or "red:satin" ("default" clears).');
  let finish: Finish | undefined;
  if (a.finish !== undefined) {
    if (!FINISHES.includes(a.finish as Finish)) throw new AgentError(`finish must be one of ${FINISHES.join(', ')}.`);
    finish = a.finish as Finish;
  }
  const suffix = a.color.split(':')[1]?.trim();
  if (suffix !== undefined && !FINISHES.includes(suffix as Finish)) throw new AgentError(`Unknown finish "${suffix}": use ${FINISHES.join(' or ')}.`);
  const material = parseMaterial(a.color, finish);
  if (material === undefined) {
    throw new AgentError(`Unknown colour "${a.color}". Colours: ${PALETTE.map((c) => c.id).join(', ')} (list_palette has names and hex). Use "default" to clear.`);
  }
  const t = targetsArg(host, a.targets === 'selection' ? undefined : a.targets);
  if (t.faces.length + t.instances.length === 0) throw new AgentError('Edges have no colour: give faces or groups/components to paint.');
  // Faces and instances of the context both live in the active mesh, so the default scope is enough.
  const { result, report } = edit(host, 'paint', (m) => ({
    faces: paintFaces(t.ids.faceIds.map((id) => m.faces.get(id)).filter((f): f is Face => !!f), material),
    groups: paintInstances(t.ids.instanceIds.map((id) => m.instances.get(id)).filter((i): i is Instance => !!i), material),
  }));
  const name = material ? getMaterial(material)!.name : 'the default colour';
  const what = [result.faces ? `${result.faces} face${result.faces === 1 ? '' : 's'}` : '', result.groups ? `${result.groups} group${result.groups === 1 ? '' : 's'}` : '']
    .filter(Boolean)
    .join(' and ');
  return done(material ? `Painted ${what || 'nothing'} ${name}.` : `Cleared the colour of ${what || 'nothing'}.`, report, {
    material,
    material_name: material ? name : null,
    painted: result,
    ...(t.edges.length ? { ignored_edges: t.edges.length } : {}),
  });
}

function setView(host: AgentHost, a: Args): ToolResult {
  if (!host.view) throw new AgentError('Changing the camera needs the app window.');
  const view = a.view === undefined ? undefined : oneOf(a.view, 'view', ['iso', 'top', 'bottom', 'front', 'back', 'left', 'right'] as const, 'iso');
  const projection = a.projection === undefined ? undefined : oneOf(a.projection, 'projection', ['perspective', 'parallel'] as const, 'perspective');
  const zoom = oneOf(a.zoom, 'zoom', ['none', 'extents', 'selection'] as const, 'none');
  host.view.setView({ view, projection, zoom });
  return { data: { message: 'Camera changed.' } };
}

// ---- Outliner ------------------------------------------------------------------------------

/** A group/component by `path` (instance ids from the top level) or `group_id` (current context). */
function outlinerTarget(host: AgentHost, a: Args): number[] {
  if (a.path !== undefined) {
    const path = intList(a.path, 'path');
    if (!path.length) throw new AgentError('path is empty: give instance ids from the top level down (see list_outliner).');
    if (!resolvePath(host.model, path)) throw new AgentError(`There is no group/component at path [${path.join(', ')}] (see list_outliner).`);
    return path;
  }
  if (a.group_id !== undefined) return [...host.model.editPath, instance(host, a.group_id, 'group_id').id];
  throw new AgentError('Give path (from list_outliner) or group_id (in the current edit context).');
}

function outlinerJSON(n: OutlinerNode): Record<string, unknown> {
  return {
    path: n.path,
    id: n.id,
    label: nodeLabel(n),
    kind: n.kind,
    definition: n.definition,
    definition_name: n.definitionName,
    instance_name: n.name || null,
    instance_count: n.instanceCount,
    hidden: n.hidden,
    locked: n.locked,
    material: n.material,
    open: n.open,
    children: n.children.map(outlinerJSON),
  };
}

function listOutliner(host: AgentHost): ToolResult {
  const tree = outlinerTree(host.model);
  let count = 0;
  const walk = (ns: OutlinerNode[]) => ns.forEach((n) => (count++, walk(n.children)));
  walk(tree);
  return { data: { count, edit_context: editContext(host.model), tree: tree.map(outlinerJSON) } };
}

function renameTool(host: AgentHost, a: Args): ToolResult {
  const path = outlinerTarget(host, a);
  if (typeof a.name !== 'string') throw new AgentError('name must be a string.');
  const name = a.name;
  const what = oneOf(a.target, 'target', ['definition', 'instance'] as const, 'definition');
  if (what === 'definition' && !name.trim()) throw new AgentError('name cannot be empty.');
  const { report } = edit(host, 'rename', (_m, model) => {
    const r = resolvePath(model, path)!;
    if (what === 'definition') renameDefinition(model, r.definition.id, name);
    else setInstanceName(r.instance, name);
  }, 'all', true);
  const r = resolvePath(host.model, path)!;
  const copies = host.model.instanceCount(r.definition.id);
  return done(
    what === 'definition'
      ? `Renamed ${r.definition.kind} definition ${r.definition.id} to "${r.definition.name}"${copies > 1 ? ` (all ${copies} copies)` : ''}.`
      : r.instance.name
        ? `Named this copy "${r.instance.name}".`
        : 'Cleared the instance name.',
    report,
    { path, definition_name: r.definition.name, instance_name: r.instance.name ?? null },
  );
}

function makeUniqueTool(host: AgentHost, a: Args): ToolResult {
  const path = outlinerTarget(host, a);
  const r = resolvePath(host.model, path)!;
  if (r.definition.kind !== 'component') throw new AgentError('Make Unique is for components; groups are always unique.');
  const { result, report } = edit(host, 'make_unique', (_m, model) => makeUnique(model, resolvePath(model, path)!.instance), 'all', true);
  if (!result) return done('Already unique: no other copy shares its definition.', report, { path, definition: r.definition.id });
  return done(`This copy now has its own definition ${result.id} ("${result.name}"); editing it no longer changes the others.`, report, {
    path,
    definition: result.id,
    definition_name: result.name,
  });
}

function setVisibility(host: AgentHost, a: Args): ToolResult {
  const paths: number[][] = [];
  if (a.paths !== undefined) {
    if (!Array.isArray(a.paths) || a.paths.length === 0 || a.paths.length > 500) throw new AgentError('paths must be a list of 1 to 500 paths.');
    for (const [i, p] of a.paths.entries()) paths.push(outlinerTarget(host, { path: p, i }));
  } else if (a.path !== undefined || a.group_id !== undefined) paths.push(outlinerTarget(host, a));
  else throw new AgentError('Give path, paths or group_id.');
  if (a.visible === undefined && a.locked === undefined) throw new AgentError('Give visible and/or locked.');
  if (a.visible !== undefined && typeof a.visible !== 'boolean') throw new AgentError('visible must be true or false.');
  if (a.locked !== undefined && typeof a.locked !== 'boolean') throw new AgentError('locked must be true or false.');
  const model = host.model;
  // Hiding or locking the open group (or one around it) closes it first, as in the app.
  if (a.visible === false || a.locked === true) {
    for (const p of paths) {
      if (model.editPath.length >= p.length && p.every((id, i) => model.editPath[i] === id)) {
        host.cancelTool?.();
        while (model.editPath.length >= p.length) model.exit();
      }
    }
  }
  const { report } = edit(host, 'set_visibility', (_m, mdl) => {
    for (const p of paths) {
      const r = resolvePath(mdl, p)!;
      if (typeof a.visible === 'boolean') setHidden(r.instance, !a.visible);
      if (typeof a.locked === 'boolean') setLocked(r.instance, a.locked);
    }
  }, 'all', true);
  if (a.visible === false) {
    const hidden = new Set(paths.filter((p) => p.slice(0, -1).join('/') === model.editPath.join('/')).map((p) => p.at(-1)!));
    host.selection.remove(host.selection.instances.filter((i) => hidden.has(i.id)));
  }
  const parts = [a.visible === undefined ? '' : a.visible ? 'shown' : 'hidden', a.locked === undefined ? '' : a.locked ? 'locked' : 'unlocked'].filter(Boolean);
  return done(`${paths.length} group(s)/component(s) ${parts.join(' and ')}.`, report, { paths });
}

function undo(host: AgentHost): ToolResult {
  host.cancelTool?.();
  const name = host.model.undo();
  return { data: { message: name ? `Undid ${name}.` : 'Nothing to undo.', undone: name, undo: host.model.undoName, redo: host.model.redoName } };
}

function redo(host: AgentHost): ToolResult {
  host.cancelTool?.();
  const name = host.model.redo();
  return { data: { message: name ? `Redid ${name}.` : 'Nothing to redo.', redone: name, undo: host.model.undoName, redo: host.model.redoName } };
}

/** Every agent tool: which access mode it needs, and its handler. Mirrors packages/mcp/src/catalog.mjs. */
export const HANDLERS: Record<string, { access: 'read' | 'edit'; run: Handler }> = {
  get_status: { access: 'read', run: getStatus },
  get_model_summary: { access: 'read', run: getModelSummary },
  get_selection: { access: 'read', run: getSelection },
  get_geometry: { access: 'read', run: getGeometry },
  measure: { access: 'read', run: measure },
  screenshot: { access: 'read', run: screenshot },
  get_printability: { access: 'read', run: printability },
  export_stl: { access: 'read', run: exportStl },
  list_palette: { access: 'read', run: listPalette },
  select: { access: 'edit', run: select },
  edit_context: { access: 'edit', run: editContextTool },
  draw_rectangle: { access: 'edit', run: drawRectangle },
  draw_circle: { access: 'edit', run: drawCircle },
  draw_line: { access: 'edit', run: drawLine },
  draw_arc: { access: 'edit', run: drawArc },
  push_pull: { access: 'edit', run: pushPullTool },
  move: { access: 'edit', run: move },
  rotate: { access: 'edit', run: rotate },
  scale: { access: 'edit', run: scale },
  mirror: { access: 'edit', run: mirror },
  flip: { access: 'edit', run: flip },
  make_group: { access: 'edit', run: makeGroupTool },
  explode: { access: 'edit', run: explodeTool },
  boolean: { access: 'edit', run: booleanTool },
  fillet: { access: 'edit', run: filletTool },
  follow_me: { access: 'edit', run: followMeTool },
  add_thread: { access: 'edit', run: threadTool },
  erase: { access: 'edit', run: erase },
  copy_selection: { access: 'read', run: copySelection },
  cut_selection: { access: 'edit', run: cutSelection },
  paste: { access: 'edit', run: pasteTool },
  paint: { access: 'edit', run: paint },
  list_outliner: { access: 'read', run: listOutliner },
  rename: { access: 'edit', run: renameTool },
  make_unique: { access: 'edit', run: makeUniqueTool },
  set_visibility: { access: 'edit', run: setVisibility },
  set_view: { access: 'edit', run: setView },
  undo: { access: 'edit', run: undo },
  redo: { access: 'edit', run: redo },
};
