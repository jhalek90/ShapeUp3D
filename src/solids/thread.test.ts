import { beforeAll, describe, expect, it } from 'vitest';
import { Selection } from '../app/Selection';
import { HANDLERS, type AgentHost } from '../agent/handlers';
import { Dispatcher, RateLimiter } from '../agent/protocol';
import { Vec3 } from '../core/math';
import type { Mesh } from '../core/Mesh';
import { Model } from '../core/Model';
import { analyzeMesh, isWatertight, modelTriangles } from '../core/solid';
import { parseSTL, writeBinarySTL } from '../core/stl';
import { meshToManifold } from './booleans';
import { loadManifold, type ManifoldToplevel } from './manifold';
import {
  addThread,
  cylinderFromEdge,
  findCylinders,
  parseThreadSize,
  planThread,
  profileKnots,
  profileRadius,
  resolveWall,
  threadDiameters,
  threadPresets,
  type ThreadOptions,
} from './thread';

// Threads: the ISO profile, hole/boss recognition, volumes against the analytic value,
// a printed bolt and nut fitting with clearance, hands, partial lengths, refusals, undo
// and the add_thread agent tool.

let api: ManifoldToplevel;
beforeAll(async () => {
  api = await loadManifold();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const CX = 19.96;
const CY = 30.01;

function setup() {
  const model = new Model();
  const host: AgentHost = { model, selection: new Selection(model) };
  let mode: 'off' | 'read' | 'edit' = 'edit';
  const d = new Dispatcher(host, () => mode, new RateLimiter(1e6, 1e6));
  let id = 1;
  const call = (tool: string, args: Record<string, unknown> = {}) => d.handle({ t: 'call', id: id++, tool, args });
  const ok = async (tool: string, args: Record<string, unknown> = {}): Promise<Data> => {
    const r = await call(tool, args);
    if (!r.ok) throw new Error(`${tool}: ${r.error}`);
    return r.data as Data;
  };
  return { model, host, call, ok, setMode: (m: typeof mode) => (mode = m) };
}

/** Wubs's part: a 20 mm cube (x 9.96–29.96, y 20.01–40.01) with a 24-sided hole through the top, made as the agent did. */
async function cubeWithHole(opts: { holeD?: number; size?: number; height?: number; through?: boolean } = {}) {
  const { holeD = 10, size = 20, height = 20, through = true } = opts;
  const s = setup();
  const rect = await s.ok('draw_rectangle', { corner: [CX - size / 2, CY - size / 2, 0], width: size, height: size });
  const up = rect.new_faces[0].normal[2] > 0 ? 1 : -1;
  await s.ok('push_pull', { face: rect.created.faces[0], distance: height * up });
  const top = [...s.model.active.faces.values()].find((f) => f.normal.z > 0.9 && f.vertices.every((v) => v.pos.z > height - 0.01))!;
  const c = await s.ok('draw_circle', { center: [CX, CY, height], radius: holeD / 2, normal: { face: top.id } });
  const disc = (c.created.faces as number[]).map((i) => s.model.active.faces.get(i)!).find((f) => f.outer.length === 24)!;
  await s.ok('push_pull', { face: disc.id, distance: through ? -height : -height / 2 });
  return s;
}

/** A free-standing round rod (a bolt shank) on the ground, centred like the hole. */
async function rod(d = 10, height = 20) {
  const s = setup();
  const c = await s.ok('draw_circle', { center: [CX, CY, 0], radius: d / 2 });
  const up = c.new_faces[0].normal[2] > 0 ? 1 : -1;
  await s.ok('push_pull', { face: c.created.faces[0], distance: height * up });
  return s;
}

function thread(model: Model, opts: Partial<ThreadOptions> & { nominal?: number; pitch?: number } = {}) {
  return model.transact('Thread', (m) => addThread(api, m, findCylinders(m)[0]!, { nominal: 10, pitch: 1.5, ...opts }));
}

function expectSolid(mesh: Mesh) {
  expect(mesh.validate()).toEqual([]);
  const r = analyzeMesh(mesh);
  expect(isWatertight(r)).toBe(true);
  return r.volume;
}

/** Exact cross-section area of the threaded surface π·mean(r²) (the same at every height), times the N-gon factor. */
function threadArea(kind: 'internal' | 'external', nominal: number, pitch: number, c: number, n = 32): number {
  const k = profileKnots(kind, nominal, pitch, c);
  let integral = 0;
  for (let i = 0; i < k.length; i++) {
    const a = k[i]!;
    const b = i + 1 < k.length ? k[i + 1]! : { u: pitch, r: k[0]!.r };
    integral += ((b.u - a.u) * (a.r * a.r + a.r * b.r + b.r * b.r)) / 3;
  }
  return Math.PI * (integral / pitch) * ((n * Math.sin((2 * Math.PI) / n)) / (2 * Math.PI));
}

function intersectionVolume(a: Mesh, b: Mesh): number {
  const A = meshToManifold(api, a, 'a');
  const B = meshToManifold(api, b, 'b');
  const I = A.intersect(B);
  const v = I.volume();
  A.delete();
  B.delete();
  I.delete();
  return v;
}

describe('thread profile and sizes', () => {
  it('has the ISO 68-1 diameters', () => {
    const int = threadDiameters('internal', 10, 1.5, 0);
    expect(int.major).toBeCloseTo(10, 9);
    expect(int.minor).toBeCloseTo(8.376, 3); // D1 = D − 1.0825 P
    const ext = threadDiameters('external', 10, 1.5, 0);
    expect(ext.minor).toBeCloseTo(8.160, 3); // d3 = d − 1.2269 P
    const c = threadDiameters('internal', 10, 1.5, 0.2);
    expect(c.major).toBeCloseTo(10.4, 9);
    expect(c.minor).toBeCloseTo(8.776, 3);
    expect(threadDiameters('external', 10, 1.5, 0.2).major).toBeCloseTo(9.6, 9);
  });

  it('profile: crest flats, 60° flanks and the external root arc', () => {
    const P = 1.5;
    const H = (Math.sqrt(3) / 2) * P;
    const nut = profileKnots('internal', 10, P, 0);
    expect(nut.map((k) => k.u)).toEqual([0, P / 8, (7 * P) / 16, (11 * P) / 16]);
    // Flank slope: 60° included angle → radial change √3 per unit of axial change.
    const slope = (nut[1]!.r - nut[2]!.r) / (nut[2]!.u - nut[1]!.u);
    expect(slope).toBeCloseTo(Math.sqrt(3), 9);
    expect(nut[3]!.u - nut[2]!.u).toBeCloseTo(P / 4, 9); // nut crest flat at the minor
    const bolt = profileKnots('external', 10, P, 0);
    expect(Math.min(...bolt.map((k) => k.r))).toBeCloseTo(5 - (17 / 24) * H, 9); // d3/2
    // The arc meets the flank (same radius as the straight flank there).
    const tangent = bolt[2]!;
    expect(tangent.r).toBeCloseTo(5 - Math.sqrt(3) * (tangent.u - P / 8), 9);
    // The bolt sits inside the nut at zero clearance everywhere.
    for (let u = 0; u < P; u += P / 97) expect(profileRadius(bolt, P, u)).toBeLessThanOrEqual(profileRadius(nut, P, u) + 1e-9);
  });

  it('presets and typed sizes', () => {
    const labels = threadPresets().map((p) => p.label);
    expect(labels).toContain('M3x0.5');
    expect(labels).toContain('M10x1.5');
    expect(labels).toContain('M10x0.75');
    expect(labels).toContain('M24x3');
    expect(parseThreadSize('M10')).toEqual({ nominal: 10, pitch: 1.5 });
    expect(parseThreadSize('m10 x 1.25')).toEqual({ nominal: 10, pitch: 1.25 });
    expect(parseThreadSize('7x1')).toEqual({ nominal: 7, pitch: 1 });
    expect(parseThreadSize('M7')).toMatch(/type the pitch/);
    expect(parseThreadSize('12')).toBeNull();
  });
});

describe('finding holes and bosses', () => {
  it("recognises the cube's through hole", async () => {
    const { model } = await cubeWithHole();
    const walls = findCylinders(model.active);
    expect(walls).toHaveLength(1);
    const w = walls[0]!;
    expect(w.kind).toBe('internal');
    expect(w.radius).toBeCloseTo(5, 6);
    expect(w.axis.z).toBeCloseTo(1, 9);
    expect(w.origin.x).toBeCloseTo(CX, 6);
    expect(w.origin.y).toBeCloseTo(CY, 6);
    expect(w.tMax - w.tMin).toBeCloseTo(20, 6);
    expect([w.openMin, w.openMax]).toEqual([true, true]);
    // From a rim edge: the end it's on.
    const rim = [...model.active.edges.values()].find((e) => e.v0.pos.z > 19.99 && e.v1.pos.z > 19.99 && Math.abs(e.v0.pos.sub(new Vec3(CX, CY, 20)).length() - 5) < 1e-6)!;
    const r = cylinderFromEdge(model.active, rim);
    expect(typeof r).not.toBe('string');
    if (typeof r !== 'string') expect(r.end).toBe('max');
  });

  it('a blind hole is closed at the floor; a boss is external', async () => {
    const blind = await cubeWithHole({ through: false });
    const w = findCylinders(blind.model.active)[0]!;
    expect([w.openMin, w.openMax]).toEqual([false, true]);
    const r = await rod();
    const b = findCylinders(r.model.active)[0]!;
    expect(b.kind).toBe('external');
    expect([b.openMin, b.openMax]).toEqual([true, true]);
  });

  it('refuses things that are not round walls', async () => {
    const { model } = await cubeWithHole();
    const side = [...model.active.faces.values()].find((f) => f.normal.x > 0.9)!;
    expect(() => resolveWall(model.active, [side], [])).toThrow(/not a round hole/);
  });
});

describe('cutting and forming threads', () => {
  it('M10x1.5 internal through the cube: watertight, analytic volume, STL export', async () => {
    const { model } = await cubeWithHole();
    const r = thread(model, { clearance: 0.2 });
    expect(r.label).toBe('M10x1.5');
    expect(r.kind).toBe('internal');
    expect(r.turns).toBeCloseTo(13.333, 3);
    expect(r.minor).toBeCloseTo(8.776, 3);
    const v = expectSolid(model.active);
    // The hole is filled and the thread space cut out: 8000 − area × 20.
    const expected = 8000 - threadArea('internal', 10, 1.5, 0.2) * 20;
    expect(Math.abs(v - expected) / (8000 - expected)).toBeLessThan(0.005);
    // The helical groove itself (beyond the minor bore) vs analytic.
    const groove = threadArea('internal', 10, 1.5, 0.2) * 20 - Math.PI * (r.minor / 2) ** 2 * 20 * ((32 * Math.sin((2 * Math.PI) / 32)) / (2 * Math.PI));
    expect(groove).toBeGreaterThan(200);
    expect(r.triangles).toBeLessThan(10000);
    // Exported STL: closed, same volume.
    const tris = parseSTL(writeBinarySTL(modelTriangles(model)));
    const stlVolume = tris.reduce((s, [p, q, w]) => s + p.dot(q.cross(w)) / 6, 0);
    expect(stlVolume).toBeCloseTo(v, 1);
    expect(findCylinders(model.active)).toHaveLength(0); // the hole is now threaded, not a plain bore
  });

  it('M6 internal: volume matches the analytic value', async () => {
    const { model } = await cubeWithHole({ holeD: 5 });
    const r = thread(model, { nominal: 6, pitch: 1, clearance: 0 });
    expect(r.major).toBeCloseTo(6, 9);
    const v = expectSolid(model.active);
    const expected = 8000 - threadArea('internal', 6, 1, 0) * 20;
    expect(Math.abs(v - expected) / (8000 - expected)).toBeLessThan(0.005);
  });

  it('M10 external on a rod: analytic volume', async () => {
    const { model } = await rod();
    const r = thread(model, { clearance: 0.2 });
    expect(r.kind).toBe('external');
    expect(r.major).toBeCloseTo(9.6, 9);
    const v = expectSolid(model.active);
    const expected = threadArea('external', 10, 1.5, 0.2) * 20;
    expect(Math.abs(v - expected) / expected).toBeLessThan(0.005);
  });

  describe('a printed bolt in the printed nut', () => {
    // One nut for all the bolts; a test per bolt keeps each well inside the timeout.
    let nut: Awaited<ReturnType<typeof cubeWithHole>>;
    beforeAll(async () => {
      nut = await cubeWithHole();
      thread(nut.model, { clearance: 0.2 });
    });
    const overlapWithBolt = async (options: Parameters<typeof thread>[1]) => {
      const bolt = await rod();
      thread(bolt.model, options);
      return intersectionVolume(nut.model.active, bolt.model.active);
    };

    it('fits with clearance', async () => {
      expect(await overlapWithBolt({ clearance: 0.2 })).toBeLessThan(1e-3);
    });

    it("interferes when 0.1 mm oversize past the nut's clearance (-0.3 + 0.2)", async () => {
      expect(await overlapWithBolt({ clearance: -0.3 })).toBeGreaterThan(1);
    });

    it('interferes when the bolt is left-hand', async () => {
      expect(await overlapWithBolt({ clearance: 0.2, hand: 'left' })).toBeGreaterThan(1);
    });
  });

  it('left-hand is the mirror image: same volume, different solid', async () => {
    const right = await cubeWithHole();
    thread(right.model, { clearance: 0.2 });
    const left = await cubeWithHole();
    thread(left.model, { clearance: 0.2, hand: 'left' });
    const vr = expectSolid(right.model.active);
    const vl = expectSolid(left.model.active);
    expect(Math.abs(vl - vr) / (8000 - vr)).toBeLessThan(0.002);
    expect(intersectionVolume(right.model.active, left.model.active)).toBeLessThan(vr - 1);
  });

  it('partial length with lead-in chamfer and runout leaves the rest of the bore alone', async () => {
    const { model } = await cubeWithHole();
    const r = thread(model, { clearance: 0.2, length: 10, chamferStart: 0.75, runout: 1.5 });
    expect(r.length).toBe(10);
    expectSolid(model.active);
    // The bottom face still has the original 24-sided 10 mm hole.
    const bottom = [...model.active.faces.values()].find((f) => f.normal.z < -0.9 && f.vertices.every((v) => v.pos.z < 0.01))!;
    expect(bottom.holes).toHaveLength(1);
    expect(bottom.holes[0]).toHaveLength(24);
    // The lead-in: the mouth on the top face is wider than the thread's major diameter.
    const top = [...model.active.faces.values()].find((f) => f.normal.z > 0.9 && f.vertices.every((v) => v.pos.z > 19.99))!;
    const mouth = Math.max(...top.holes[0]!.map((v) => Math.hypot(v.pos.x - CX, v.pos.y - CY)));
    expect(mouth).toBeGreaterThan(5.2 + 0.7);
  });

  it('threads a blind hole from its mouth', async () => {
    const { model } = await cubeWithHole({ through: false });
    thread(model, { clearance: 0.2 });
    expectSolid(model.active);
  });

  it('refuses short holes, thin walls, closed starts and long lengths', async () => {
    const short = await cubeWithHole({ height: 2.5 });
    expect(() => thread(short.model)).toThrow(/at least 2 pitches/);
    const thin = await cubeWithHole({ size: 11 });
    expect(() => thread(thin.model)).toThrow(/too thin/);
    const blind = await cubeWithHole({ through: false });
    expect(() => thread(blind.model, { start: 'min' })).toThrow(/open end/);
    const ok = await cubeWithHole();
    expect(() => thread(ok.model, { length: 25 })).toThrow(/at most 20 mm/);
    // Nothing changed on refusal.
    expect(analyzeMesh(ok.model.active).volume).toBeCloseTo(6447.09, 1);
  });

  it('plans without building (diameters, default start)', async () => {
    const { model } = await cubeWithHole();
    const p = planThread(findCylinders(model.active)[0]!, { nominal: 10, pitch: 1.5, clearance: 0.15 });
    expect(p.start).toBe('max');
    expect(p.major).toBeCloseTo(10.3, 9);
    expect(p.innerOpen).toBe(true);
  });

  it('is one undo step', async () => {
    const { model } = await cubeWithHole();
    const before = analyzeMesh(model.active).volume;
    model.transact('Thread M10x1.5', (m) => addThread(api, m, findCylinders(m)[0]!, { nominal: 10, pitch: 1.5 }));
    const after = analyzeMesh(model.active).volume;
    expect(model.undoName).toBe('Thread M10x1.5');
    model.undo();
    expect(analyzeMesh(model.active).volume).toBeCloseTo(before, 6);
    model.redo();
    expect(analyzeMesh(model.active).volume).toBeCloseTo(after, 6);
  });
});

describe('add_thread agent tool', () => {
  it('threads the only hole, reports diameters, and is one Agent undo step', async () => {
    const s = await cubeWithHole();
    const d = await s.ok('add_thread', { size: 'M10', clearance: 0.2, chamfer: 0.75 });
    expect(d.thread).toMatchObject({ label: 'M10x1.5', kind: 'internal', hand: 'right', major: 10.4, length: 20 });
    expect(d.thread.minor).toBeCloseTo(8.776, 3);
    expect(d.valid).toBe(true);
    expect(d.context.watertight).toBe(true);
    expect(d.undo_name).toBe('Agent: Thread M10x1.5');
    expect(String(d.message)).toMatch(/M10x1\.5 internal/);
    await s.ok('undo');
    expect(analyzeMesh(s.model.active).volume).toBeCloseTo(6447.09, 1);
  });

  it('takes wall faces, a rim edge, custom sizes and checks its arguments', async () => {
    const s = await cubeWithHole();
    const wall = findCylinders(s.model.active)[0]!;
    const bad = await s.call('add_thread', { faces: [wall.faces[0]!.id], size: 'M7' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/pitch/);
    const neg = await s.call('add_thread', { size: 'M10', clearance: -1 });
    expect(neg.ok).toBe(false);
    const d = await s.ok('add_thread', { faces: [wall.faces[3]!.id], diameter: 10, pitch: 1.25, hand: 'left', length: 12 });
    expect(d.thread).toMatchObject({ label: 'M10x1.25', hand: 'left', length: 12 });
  });

  it('needs Read + edit', async () => {
    const s = await cubeWithHole();
    s.setMode('read');
    const r = await s.call('add_thread', { size: 'M10' });
    expect(r.ok).toBe(false);
    expect(HANDLERS.add_thread!.access).toBe('edit');
  });
});

describe('typed thread options', () => {
  it('reads sizes and options from the Measurements box', async () => {
    const { parseThreadInput } = await import('../tools/ThreadTool');
    expect(parseThreadInput('M10x1.25, 0.15c, 12L, 0.5ch, lh', 'mm')).toEqual({
      size: { nominal: 10, pitch: 1.25 },
      clearance: 0.15,
      length: 12,
      chamfer: 0.5,
      hand: 'left',
    });
    expect(parseThreadInput('M8 full rh 1ro 48s', 'mm')).toEqual({ size: { nominal: 8, pitch: 1.25 }, length: null, hand: 'right', runout: 1, segments: 48 });
    expect(parseThreadInput('auto', 'mm')).toEqual({ size: null });
    expect(parseThreadInput('8', 'mm')).toEqual({ size: { nominal: 8, pitch: 1.25 } });
    expect(parseThreadInput('7', 'mm')).toMatch(/pitch/);
    expect(parseThreadInput('M7', 'mm')).toMatch(/pitch/);
    expect(parseThreadInput('banana', 'mm')).toMatch(/isn't understood/);
  });
});
