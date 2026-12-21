import { Transform } from '../core/affine';
import { buildFromTriangles } from '../core/importMesh';
import { TOL, Vec3 } from '../core/math';
import type { Instance, Mesh, Vertex } from '../core/Mesh';
import type { Model } from '../core/Model';
import { capturePaint, paintTriangles, type PaintPatch } from '../core/paintTransfer';
import { analyzeMesh, isWatertight } from '../core/solid';
import type { Triangle } from '../core/stl';
import { triangulateFaceVertices } from '../core/triangulate';
import type { ManifoldToplevel } from './manifold';

// Solid tools (Union, Subtract, Intersect, Trim, Split, Outer Shell) on groups/components, done by the
// Manifold kernel. The bridge: each body's faces are triangulated in world space
// (transforms applied, curves already faceted) into a Manifold mesh, the boolean
// runs there, and the resulting triangles come back through the STL-import path
// (buildFromTriangles), which welds, merges coplanar triangles into real faces and
// softens facet edges under 20°. No three.js here, so this runs in Node tests.

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

export type BooleanOp = 'union' | 'subtract' | 'intersect';
/** All solid tools: the booleans plus Trim, Split and Outer Shell. */
export type SolidOp = BooleanOp | 'trim' | 'split' | 'outerShell';

export const SOLID_NAMES: Record<SolidOp, string> = {
  union: 'Union',
  subtract: 'Subtract',
  intersect: 'Intersect',
  trim: 'Trim',
  split: 'Split',
  outerShell: 'Outer Shell',
};
export const BOOLEAN_NAMES: Record<BooleanOp, string> = SOLID_NAMES;

/** One mesh of a body (the group's own, or a nested group's), with its transform to world coordinates. */
export interface BodyPart {
  mesh: Mesh;
  name: string;
  toWorld: Transform;
  /** Colour its unpainted faces show: the innermost painted instance's (null = none). */
  inherited?: string | null;
}

/**
 * The meshes making up a group/component in the active mesh, nested ones included.
 * The active mesh is in world coordinates (an open group's geometry is moved into
 * world space while it's edited), so an instance's transform leads to world space.
 */
export function bodyParts(model: Model, inst: Instance): BodyPart[] {
  const out: BodyPart[] = [];
  const walk = (i: Instance, parent: Transform, seen: readonly number[], outer: string | null) => {
    const def = model.definitions.get(i.definition);
    if (!def || seen.includes(def.id)) return;
    let t = parent.multiply(i.transform);
    if (def.frame) t = t.multiply(def.frame.inverse());
    const inherited = i.material ?? outer;
    out.push({ mesh: def.mesh, name: def.name, toWorld: t, inherited });
    for (const inner of def.mesh.instances.values()) walk(inner, t, [...seen, def.id], inherited);
  };
  walk(inst, Transform.IDENTITY, [], null);
  return out;
}

export function bodyName(model: Model, inst: Instance): string {
  return model.definitions.get(inst.definition)?.name ?? 'Group';
}

/** Why a group can't take part in a boolean. */
export interface BodyProblem {
  instance: Instance;
  /** Plain description, e.g. "Group 2 is not watertight: 4 open edges (gaps)." */
  message: string;
  /** The meshes with the problem (for "Show problems"). */
  meshes: Mesh[];
}

/**
 * Checks that every body is a closed solid. Bodies with gaps, tangled edges or
 * reversed faces are refused, not silently repaired.
 */
export function checkBodies(model: Model, instances: readonly Instance[]): BodyProblem[] {
  const problems: BodyProblem[] = [];
  for (const inst of instances) {
    const name = bodyName(model, inst);
    const parts = bodyParts(model, inst).filter((p) => p.mesh.faces.size > 0);
    if (parts.length === 0) {
      problems.push({ instance: inst, message: `${name} has no faces, so it isn't a solid.`, meshes: [] });
      continue;
    }
    for (const p of parts) {
      const r = analyzeMesh(p.mesh);
      if (isWatertight(r)) continue;
      const issues: string[] = [];
      if (r.openEdges.length) issues.push(`${r.openEdges.length} open edge${r.openEdges.length === 1 ? '' : 's'} (gaps)`);
      if (r.tangledEdges.length) issues.push(`${r.tangledEdges.length} edge${r.tangledEdges.length === 1 ? '' : 's'} shared by 3 or more faces`);
      if (r.reversedEdges.length) issues.push('reversed faces');
      const where = p.name === name ? name : `${p.name} (inside ${name})`;
      problems.push({ instance: inst, message: `${where} is not watertight: ${issues.join(', ')}.`, meshes: [p.mesh] });
    }
  }
  return problems;
}

export interface BooleanOptions {
  /** Leave the original groups in place (the result is added next to them). */
  keepOriginals?: boolean;
}

export interface BooleanResult {
  /** The new group, or null if the result was empty (nothing changed). */
  instance: Instance | null;
  /** Volume of the result in mm³. */
  volume: number;
}

/**
 * Runs a boolean on two or more groups/components of `mesh` (the active mesh),
 * in a model transaction. Union/Intersect combine all of them; Subtract removes
 * the second and later ones from the first. The result is a new group named after
 * the first operand; the operands are removed unless `keepOriginals`. Throws if
 * a body isn't solid (check with checkBodies first) or the result can't be rebuilt
 * as a clean solid; the transaction then leaves the model unchanged.
 */
export function booleanInstances(
  api: ManifoldToplevel,
  model: Model,
  mesh: Mesh,
  op: BooleanOp,
  instances: readonly Instance[],
  options: BooleanOptions = {},
): BooleanResult {
  const r = solidOperation(api, model, mesh, op, instances, options);
  return { instance: r.instances[0] ?? null, volume: r.volume };
}

export interface SolidResult {
  /** The new groups (empty if every result was empty: then nothing changed). */
  instances: Instance[];
  /** Total volume of the results in mm³. */
  volume: number;
}

/** Smallest number of bodies each operation takes. */
export const MIN_BODIES: Record<SolidOp, number> = { union: 2, subtract: 2, intersect: 2, trim: 2, split: 2, outerShell: 1 };

/**
 * Any solid tool on groups/components of the active mesh (run it in a model
 * transaction with scope 'all'):
 * - union / intersect / subtract: see booleanInstances.
 * - trim: the first body cuts the second; the second is replaced by what's left of
 *   it and the first (the cutter) stays (SketchUp's Trim).
 * - split: A − B, B − A and the overlap A ∩ B become three separate groups.
 * - outerShell: the union of all, keeping only the outside skin: internal voids and
 *   bodies enclosed in them are dropped (SketchUp's Outer Shell). Works on one body
 *   too, to clear out its voids.
 * Originals are removed unless `keepOriginals` (Trim's cutter always stays).
 */
export function solidOperation(
  api: ManifoldToplevel,
  model: Model,
  mesh: Mesh,
  op: SolidOp,
  instances: readonly Instance[],
  options: BooleanOptions = {},
): SolidResult {
  const name = SOLID_NAMES[op];
  if (instances.length < MIN_BODIES[op]) throw new Error(`${name} needs ${MIN_BODIES[op] === 1 ? 'a group or component' : 'two or more groups or components'}.`);
  if ((op === 'trim' || op === 'split') && instances.length !== 2) throw new Error(`${name} works on exactly two groups or components.`);
  const problems = checkBodies(model, instances);
  if (problems.length) throw new Error(problems.map((p) => p.message).join(' '));

  const owned: Manifold[] = [];
  const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
  try {
    // Welding tolerance as Manifold precision: features thinner than TOL (slivers from
    // nearly-coplanar faces) collapse there instead of being welded into bad geometry here.
    const parts = instances.map((inst) => bodyParts(model, inst).filter((p) => p.mesh.faces.size > 0));
    let scale = 1;
    for (const list of parts) for (const p of list) for (const v of p.mesh.vertices.values()) {
      const w = p.toWorld.apply(v.pos);
      scale = Math.max(scale, Math.abs(w.x), Math.abs(w.y), Math.abs(w.z));
    }
    const precision = Math.max(TOL / scale, api.MIN_RELATIVE_PRECISION);

    const bodies = parts.map((list, i) => {
      const pieces = list.map((p) => keep(toManifold(api, p, bodyName(model, instances[i]!))));
      const body = pieces.length === 1 ? pieces[0]! : keep(api.Manifold.union(pieces));
      return keep(body.withPrecision(precision));
    });
    const names = instances.map((i) => bodyName(model, i));
    const [a, b] = bodies as [Manifold, Manifold];
    // Colours: result faces keep their operand's colour (the first operand wins where
    // faces coincide). A cutter's own colour shows on the walls it cuts only if it is
    // painted; an unpainted cutter's cut walls take the target's colour instead.
    const paintOf = (i: number, weak: boolean) => parts[i]!.flatMap((p) => paintOfPart(p, weak));
    const all = () => parts.flatMap((_, i) => paintOf(i, false));
    const without = (keepIdx: number) => [...paintOf(keepIdx, false), ...parts.flatMap((_, i) => (i === keepIdx ? [] : paintOf(i, true)))];

    // Each output: the kernel result and the name of its new group.
    const outputs: { result: Manifold; name: string; outerOnly?: boolean; paint: () => PaintPatch[] }[] =
      op === 'union' ? [{ result: keep(api.Manifold.union(bodies)), name: names[0]!, paint: all }]
      : op === 'intersect' ? [{ result: keep(api.Manifold.intersection(bodies)), name: names[0]!, paint: all }]
      : op === 'subtract' ? [{ result: keep(a.subtract(bodies.length === 2 ? b : keep(api.Manifold.union(bodies.slice(1))))), name: names[0]!, paint: () => without(0) }]
      : op === 'trim' ? [{ result: keep(b.subtract(a)), name: names[1]!, paint: () => without(1) }]
      : op === 'split' ? [
          { result: keep(a.subtract(b)), name: names[0]!, paint: () => without(0) },
          { result: keep(b.subtract(a)), name: names[1]!, paint: () => without(1) },
          { result: keep(a.intersect(b)), name: `${names[0]} ∩ ${names[1]}`, paint: all },
        ]
      : [{ result: bodies.length === 1 ? a : keep(api.Manifold.union(bodies)), name: names[0]!, outerOnly: true, paint: all }]; // prettier-ignore

    const created: Instance[] = [];
    let volume = 0;
    for (const out of outputs) {
      const status = out.result.status();
      if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this ${name} (${status}).`);
      if (out.result.isEmpty()) continue;
      const m = out.result.getMesh64();
      let tris = trianglesOf(m.vertProperties, m.numProp, m.triVerts);
      if (out.outerOnly) tris = outerShellTriangles(m.vertProperties, m.numProp, m.triVerts);
      if (tris.length === 0) continue;
      volume += tris.reduce((s, [p, q, r]) => s + p.dot(q.cross(r)) / 6, 0);
      created.push(addResultGroup(model, mesh, tris, out.name, name, out.paint()));
    }
    if (created.length === 0) return { instances: [], volume: 0 };
    if (!options.keepOriginals) {
      for (const inst of instances) if (op !== 'trim' || inst !== instances[0]) mesh.instances.delete(inst.id);
    }
    return { instances: created, volume };
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
}

/**
 * A boolean on plain meshes already in world coordinates (`a` combined, then with
 * `b`), returning the result's triangles (empty if nothing is left). Used by
 * Follow Me to merge a sweep into the solid it touches. Throws on kernel errors.
 */
export function booleanMeshTriangles(api: ManifoldToplevel, op: BooleanOp, a: readonly Mesh[], b: Mesh): Triangle[] {
  const owned: Manifold[] = [];
  const keep = <T extends Manifold>(m: T): T => (owned.push(m), m);
  try {
    let scale = 1;
    for (const m of [...a, b]) for (const v of m.vertices.values()) scale = Math.max(scale, Math.abs(v.pos.x), Math.abs(v.pos.y), Math.abs(v.pos.z));
    const precision = Math.max(TOL / scale, api.MIN_RELATIVE_PRECISION);
    const body = (m: Mesh, label: string) => keep(keep(toManifold(api, { mesh: m, name: label, toWorld: Transform.IDENTITY }, label)).withPrecision(precision));
    const pieces = a.map((m) => body(m, 'The solid'));
    const A = pieces.length === 1 ? pieces[0]! : keep(keep(api.Manifold.union(pieces)).withPrecision(precision));
    const B = body(b, 'The sweep');
    const result = keep(op === 'union' ? api.Manifold.union([A, B]) : op === 'subtract' ? A.subtract(B) : A.intersect(B));
    const status = result.status();
    if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this (${status}).`);
    if (result.isEmpty()) return [];
    const m = result.getMesh64();
    return trianglesOf(m.vertProperties, m.numProp, m.triVerts);
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
}

/** Builds triangles into a new group placed at their low corner (as Make Group does); throws if it isn't a clean solid. */
export function addResultGroup(model: Model, mesh: Mesh, tris: Triangle[], name: string, opName: string, paint: readonly PaintPatch[] = []): Instance {
  const corner = tris.reduce(
    (c, t) => t.reduce((m, p) => new Vec3(Math.min(m.x, p.x), Math.min(m.y, p.y), Math.min(m.z, p.z)), c),
    new Vec3(Infinity, Infinity, Infinity),
  );
  const local = tris.map((t) => t.map((p) => p.sub(corner)) as Triangle);
  const def = model.addDefinition('group', name);
  buildFromTriangles(def.mesh, local, 1, paintTriangles(tris, paint));
  const check = analyzeMesh(def.mesh);
  if (!isWatertight(check) || def.mesh.validate().length > 0) {
    throw new Error(`The ${opName} result couldn't be rebuilt as a clean solid (details finer than ${TOL} mm?). Nothing was changed.`);
  }
  return mesh.addInstance(def.id, Transform.translation(corner));
}

/**
 * The triangles of a closed result without its inner shells: shells facing inward
 * (voids) go, and so do shells lying inside another kept shell (a body floating in
 * a void).
 */
function outerShellTriangles(props: ArrayLike<number>, numProp: number, triVerts: ArrayLike<number>): Triangle[] {
  const all = trianglesOf(props, numProp, triVerts);
  // Shells: triangles connected through shared vertices (Manifold's output is indexed).
  const nv = props.length / numProp;
  const parent = Array.from({ length: nv }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  for (let t = 0; t < triVerts.length; t += 3) {
    parent[find(triVerts[t]!)] = find(triVerts[t + 1]!);
    parent[find(triVerts[t + 1]!)] = find(triVerts[t + 2]!);
  }
  const shells = new Map<number, Triangle[]>();
  for (let t = 0; t < triVerts.length; t += 3) {
    const root = find(triVerts[t]!);
    (shells.get(root) ?? shells.set(root, []).get(root)!).push(all[t / 3]!);
  }
  const volumeOf = (ts: Triangle[]) => ts.reduce((s, [p, q, r]) => s + p.dot(q.cross(r)) / 6, 0);
  const outward = [...shells.values()].filter((ts) => volumeOf(ts) > 0);
  const kept = outward.filter((ts) => !outward.some((other) => other !== ts && pointInside(ts[0]![0], other)));
  return kept.flat();
}

/** Ray-parity test: is p inside the closed triangle shell? */
function pointInside(p: Vec3, tris: readonly Triangle[]): boolean {
  // An irrational-ish direction, so the ray almost never grazes an edge or vertex.
  const d = new Vec3(0.5773, 0.5779, 0.5769).normalize();
  let hits = 0;
  for (const [a, b, c] of tris) {
    const e1 = b.sub(a);
    const e2 = c.sub(a);
    const h = d.cross(e2);
    const det = e1.dot(h);
    if (Math.abs(det) < 1e-12) continue;
    const s = p.sub(a);
    const u = s.dot(h) / det;
    if (u < 0 || u > 1) continue;
    const q = s.cross(e1);
    const v = d.dot(q) / det;
    if (v < 0 || u + v > 1) continue;
    if (e2.dot(q) / det > 0) hits++;
  }
  return hits % 2 === 1;
}

/** A body part's faces (world coordinates, effective colours) for colour transfer. */
export function paintOfPart(part: BodyPart, weak = false): PaintPatch[] {
  return capturePaint(part.mesh.faces.values(), { toWorld: part.toWorld, inherited: part.inherited ?? null, weak });
}

/** A plain mesh (already in the wanted coordinates) as a Manifold; throws a readable error if it's not a clean solid. */
export function meshToManifold(api: ManifoldToplevel, mesh: Mesh, label: string): Manifold {
  return toManifold(api, { mesh, name: label, toWorld: Transform.IDENTITY }, label);
}

/** A body mesh as a Manifold, in world coordinates. Throws a readable error if it's not a clean solid. */
export function toManifold(api: ManifoldToplevel, part: BodyPart, bodyLabel: string): Manifold {
  const index = new Map<Vertex, number>();
  const pos: number[] = [];
  const tri: number[] = [];
  // A mirroring transform turns faces inside out; undo that in the winding.
  const flip = part.toWorld.determinant() < 0;
  for (const f of part.mesh.faces.values()) {
    for (const t of triangulateFaceVertices(f)) {
      const ids = t.map((v) => {
        let i = index.get(v);
        if (i === undefined) {
          i = index.size;
          index.set(v, i);
          const w = part.toWorld.apply(v.pos);
          pos.push(w.x, w.y, w.z);
        }
        return i;
      });
      if (flip) ids.reverse();
      tri.push(...ids);
    }
  }
  try {
    return new api.Manifold(new api.Mesh64({ numProp: 3, vertProperties: new Float64Array(pos), triVerts: new Uint32Array(tri) }));
  } catch (err) {
    const code = (err as { code?: string }).code;
    const why = code === 'NotManifold' ? 'some edges are shared by more than two faces, or it is not closed' : (code ?? (err as Error).message);
    throw new Error(`${bodyLabel} isn't a clean solid (${why}).`);
  }
}

export function trianglesOf(props: ArrayLike<number>, numProp: number, triVerts: ArrayLike<number>): Triangle[] {
  const at = (i: number) => new Vec3(props[i * numProp]!, props[i * numProp + 1]!, props[i * numProp + 2]!);
  const out: Triangle[] = [];
  for (let i = 0; i < triVerts.length; i += 3) out.push([at(triVerts[i]!), at(triVerts[i + 1]!), at(triVerts[i + 2]!)]);
  return out;
}
