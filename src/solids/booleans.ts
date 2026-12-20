import { Transform } from '../core/affine';
import { buildFromTriangles } from '../core/importMesh';
import { TOL, Vec3 } from '../core/math';
import type { Instance, Mesh, Vertex } from '../core/Mesh';
import type { Model } from '../core/Model';
import { analyzeMesh, isWatertight } from '../core/solid';
import type { Triangle } from '../core/stl';
import { triangulateFaceVertices } from '../core/triangulate';
import type { ManifoldToplevel } from './manifold';

// Solid booleans (Union, Subtract, Intersect) on groups/components, done by the
// Manifold kernel. The bridge: each body's faces are triangulated in world space
// (transforms applied, curves already faceted) into a Manifold mesh, the boolean
// runs there, and the resulting triangles come back through the STL-import path
// (buildFromTriangles), which welds, merges coplanar triangles into real faces and
// softens facet edges under 20°. No three.js here, so this runs in Node tests.

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

export type BooleanOp = 'union' | 'subtract' | 'intersect';

export const BOOLEAN_NAMES: Record<BooleanOp, string> = { union: 'Union', subtract: 'Subtract', intersect: 'Intersect' };

/** One mesh of a body (the group's own, or a nested group's), with its transform to world coordinates. */
interface BodyPart {
  mesh: Mesh;
  name: string;
  toWorld: Transform;
}

/**
 * The meshes making up a group/component in the active mesh, nested ones included.
 * The active mesh is in world coordinates (an open group's geometry is moved into
 * world space while it's edited), so an instance's transform leads to world space.
 */
function bodyParts(model: Model, inst: Instance): BodyPart[] {
  const out: BodyPart[] = [];
  const walk = (i: Instance, parent: Transform, seen: readonly number[]) => {
    const def = model.definitions.get(i.definition);
    if (!def || seen.includes(def.id)) return;
    let t = parent.multiply(i.transform);
    if (def.frame) t = t.multiply(def.frame.inverse());
    out.push({ mesh: def.mesh, name: def.name, toWorld: t });
    for (const inner of def.mesh.instances.values()) walk(inner, t, [...seen, def.id]);
  };
  walk(inst, Transform.IDENTITY, []);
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
  if (instances.length < 2) throw new Error(`${BOOLEAN_NAMES[op]} needs two or more groups or components.`);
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
    const result = keep(
      op === 'union'
        ? api.Manifold.union(bodies)
        : op === 'intersect'
          ? api.Manifold.intersection(bodies)
          : bodies[0]!.subtract(bodies.length === 2 ? bodies[1]! : keep(api.Manifold.union(bodies.slice(1)))),
    );
    const status = result.status();
    if (status !== 'NoError') throw new Error(`The solid kernel couldn't do this ${BOOLEAN_NAMES[op]} (${status}).`);
    if (result.isEmpty()) return { instance: null, volume: 0 };

    const out = result.getMesh64();
    const tris = trianglesOf(out.vertProperties, out.numProp, out.triVerts);
    const volume = result.volume();

    // The new group's origin: the low corner of the result (as Make Group does).
    const corner = tris.reduce(
      (c, t) => t.reduce((m, p) => new Vec3(Math.min(m.x, p.x), Math.min(m.y, p.y), Math.min(m.z, p.z)), c),
      new Vec3(Infinity, Infinity, Infinity),
    );
    const local = tris.map((t) => t.map((p) => p.sub(corner)) as Triangle);
    const def = model.addDefinition('group', bodyName(model, instances[0]!));
    buildFromTriangles(def.mesh, local);
    const check = analyzeMesh(def.mesh);
    if (!isWatertight(check) || def.mesh.validate().length > 0) {
      throw new Error(`The ${BOOLEAN_NAMES[op]} result couldn't be rebuilt as a clean solid (details finer than ${TOL} mm?). Nothing was changed.`);
    }
    const instance = mesh.addInstance(def.id, Transform.translation(corner));
    if (!options.keepOriginals) for (const inst of instances) mesh.instances.delete(inst.id);
    return { instance, volume };
  } finally {
    for (const m of new Set(owned)) m.delete();
  }
}

/** A body mesh as a Manifold, in world coordinates. Throws a readable error if it's not a clean solid. */
function toManifold(api: ManifoldToplevel, part: BodyPart, bodyLabel: string): Manifold {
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

function trianglesOf(props: ArrayLike<number>, numProp: number, triVerts: ArrayLike<number>): Triangle[] {
  const at = (i: number) => new Vec3(props[i * numProp]!, props[i * numProp + 1]!, props[i * numProp + 2]!);
  const out: Triangle[] = [];
  for (let i = 0; i < triVerts.length; i += 3) out.push([at(triVerts[i]!), at(triVerts[i + 1]!), at(triVerts[i + 2]!)]);
  return out;
}
