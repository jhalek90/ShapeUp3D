import { beforeAll, describe, expect, it } from 'vitest';
import { Selection } from '../app/Selection';
import { Vec3 } from '../core/math';
import { Model } from '../core/Model';
import { analyzeMesh, isWatertight } from '../core/solid';
import { loadManifold } from '../solids/manifold';
import { HANDLERS, type AccessMode, type AgentHost } from './handlers';
import { Dispatcher, RateLimiter, type ResultMessage } from './protocol';

// The agent tools against a headless model (no browser): every read tool on a sample
// model, every edit tool changes the model as asked, passes mesh.validate() and is one
// undo step named "Agent: <tool>".

beforeAll(async () => {
  await loadManifold();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(mode: AccessMode = 'edit') {
  const model = new Model();
  const host: AgentHost = { model, selection: new Selection(model) };
  let id = 1;
  let current = mode;
  const d = new Dispatcher(host, () => current, new RateLimiter(1e6, 1e6));
  const call = async (tool: string, args: Record<string, unknown> = {}): Promise<ResultMessage> => d.handle({ t: 'call', id: id++, tool, args });
  /** Calls a tool that must succeed; returns its data. */
  const ok = async (tool: string, args: Record<string, unknown> = {}): Promise<Data> => {
    const r = await call(tool, args);
    if (!r.ok) throw new Error(`${tool}: ${r.error}`);
    return r.data as Data;
  };
  return { model, host, call, ok, setMode: (m: AccessMode) => (current = m), log: d.log };
}

/** A w × d × h box from the origin, as loose geometry; returns the top face id. */
async function box(ok: (t: string, a?: Record<string, unknown>) => Promise<Data>, w = 20, d = 10, h = 5, at: number[] = [0, 0, 0]) {
  const rect = await ok('draw_rectangle', { corner: at, width: w, height: d });
  // Faces drawn on the ground face down (as in SketchUp): pull against the normal to go up.
  const up = rect.new_faces[0].normal[2] > 0 ? 1 : -1;
  const pulled = await ok('push_pull', { face: rect.created.faces[0], distance: h * up });
  return { rect, pulled };
}

describe('agent read tools', () => {
  it('get_status describes the app and context', async () => {
    const { ok } = setup('read');
    const s = await ok('get_status');
    expect(s).toMatchObject({ app: 'ShapeUp3d', connected: true, access: 'read only', model_units: 'mm', edit_context: [], undo: null, selected: 0 });
  });

  it('summary, selection, geometry, measure and printability on a box group', async () => {
    const { ok, model } = setup();
    await box(ok);
    const loose = model.active;
    // Measure two opposite faces of the loose box before grouping.
    const faces = [...loose.faces.values()];
    const top = faces.find((f) => f.normal.z > 0.9)!;
    const bottom = faces.find((f) => f.normal.z < -0.9)!;
    const m = await ok('measure', { a: { face: top.id }, b: { face: bottom.id } });
    expect(m.parallel).toBe(true);
    expect(m.distance_between_planes).toBeCloseTo(5);
    expect((await ok('measure', { a: { point: [0, 0, 0] }, b: { point: [3, 4, 0] } })).distance).toBe(5);
    const edge = [...loose.edges.values()].find((e) => Math.abs(e.length - 20) < 1e-6)!;
    expect((await ok('measure', { a: { edge: edge.id }, b: { face: top.id } })).angle_to_face).toBeCloseTo(0);

    const g = await ok('make_group', { targets: { faces: faces.map((f) => f.id) }, name: 'Block' });
    const sum = await ok('get_model_summary');
    expect(sum.groups).toHaveLength(1);
    expect(sum.groups[0]).toMatchObject({ id: g.group_id, name: 'Block', kind: 'group', faces: 6, watertight: true });
    expect(sum.groups[0].volume).toBeCloseTo(1000);
    expect(sum.groups[0].bounds.size).toEqual([20, 10, 5]);
    expect(sum.total.faces).toBe(6);

    const sel = await ok('get_selection');
    expect(sel.counts).toEqual({ faces: 0, edges: 0, groups: 1 });
    expect(sel.groups[0]).toMatchObject({ id: g.group_id, watertight: true });

    const geo = await ok('get_geometry', { group_id: g.group_id });
    expect(geo.total_faces).toBe(6);
    expect(geo.vertices).toHaveLength(8);
    expect(geo.truncated).toBe(false);
    const paged = await ok('get_geometry', { group_id: g.group_id, limit: 4 });
    expect(paged).toMatchObject({ truncated: true, next_offset: 4 });
    expect(paged.faces).toHaveLength(4);

    const p = await ok('get_printability', { checks: ['wall', 'overhang'], wall_threshold: 2 });
    expect(p.all_watertight).toBe(true);
    expect(p.wall.thinnest).toBeCloseTo(5, 0);
    expect(p.overhang.orientations).toHaveLength(6);

    const stl = await ok('export_stl', { save: true });
    expect(stl.triangles).toBe(12);
    expect(stl.volume).toBeCloseTo(1000);
    expect(atob(stl.stl_base64).length).toBe(84 + 50 * 12);
  });

  it('screenshot and set_view need the app window', async () => {
    const { call } = setup();
    expect((await call('screenshot')).error).toMatch(/app window/);
    expect((await call('set_view', { view: 'top' })).error).toMatch(/app window/);
  });

  it('screenshot passes the view options to the app and returns a PNG image', async () => {
    const { host, ok, call } = setup('read');
    let asked: unknown;
    host.view = {
      screenshot: async (o) => ((asked = o), { base64: 'iVBORw0KGgo=', width: 640, height: 400 }),
      setView: () => {},
    };
    const r = await call('screenshot', { view: 'top' });
    expect(asked).toEqual({ view: 'top', zoom: 'extents', width: 1024 });
    expect(r.image).toEqual({ base64: 'iVBORw0KGgo=', mime: 'image/png' });
    expect((await ok('screenshot', {})).zoom).toBe('none');
  });
});

describe('agent edit tools', () => {
  it('each edit is one undo step named after the tool and leaves valid meshes', async () => {
    const { ok, model } = setup();
    const r = await ok('draw_rectangle', { corner: [0, 0, 0], width: 10, height: 10 });
    expect(r).toMatchObject({ changed: true, undo_name: 'Agent: draw_rectangle', valid: true });
    expect(r.created.faces).toHaveLength(1);
    expect(r.created.edges).toHaveLength(4);
    const pp = await ok('push_pull', { face: r.created.faces[0], distance: 10 });
    expect(pp).toMatchObject({ undo_name: 'Agent: push_pull', valid: true, context: { watertight: true } });
    expect(Math.abs(pp.context.volume)).toBeCloseTo(1000);
    expect((await ok('undo')).undone).toBe('Agent: push_pull');
    expect(model.active.faces.size).toBe(1);
    expect((await ok('redo')).redone).toBe('Agent: push_pull');
    expect(model.active.faces.size).toBe(6);
  });

  it('draws circles, polygons, lines and arcs', async () => {
    const { ok, model } = setup();
    const c = await ok('draw_circle', { center: [0, 0, 0], radius: 5 });
    expect(c.created.faces).toHaveLength(1);
    expect(c.created.edges).toHaveLength(24);
    const poly = await ok('draw_circle', { center: [0, 50, 0], radius: 5, polygon: true });
    expect(poly.created.edges).toHaveLength(6);
    const side = await ok('draw_circle', { center: [50, 0, 10], radius: 3, normal: 'x', segments: 12 });
    expect(side.created.faces).toHaveLength(1);
    expect(Math.abs(model.active.faces.get(side.created.faces[0])!.normal.x)).toBeCloseTo(1);
    const line = await ok('draw_line', { points: [[100, 0, 0], [110, 0, 0], [110, 10, 0]], closed: true });
    expect(line.created.faces).toHaveLength(1);
    const a3 = await ok('draw_arc', { start: [200, 0, 0], mid: [205, 5, 0], end: [210, 0, 0], segments: 8 });
    expect(a3.created.edges).toHaveLength(8);
    expect(a3.radius).toBeCloseTo(5);
    const ac = await ok('draw_arc', { center: [300, 0, 0], start: [310, 0, 0], angle: 90 });
    expect(ac.created.edges).toHaveLength(12);
    expect(model.active.validate()).toEqual([]);
  });

  it('draws on a face and on the vertical axis planes', async () => {
    const { ok, model } = setup();
    await box(ok);
    const top = [...model.active.faces.values()].find((f) => f.normal.z > 0.9)!;
    const r = await ok('draw_rectangle', { corner: [5, 2, 99], width: 4, height: 3, plane: { face: top.id } });
    expect(r.created.faces.length).toBeGreaterThanOrEqual(1);
    const inner = model.active.faces.get(r.created.faces.find((id: number) => model.active.faces.get(id)!.outer.length === 4 && Math.abs(model.active.faces.get(id)!.outer[0]!.pos.z - 5) < 1e-6))!;
    expect(inner).toBeDefined();
    const v = await ok('draw_rectangle', { corner: [100, 0, 0], width: 10, height: 10, plane: 'xz' });
    expect(Math.abs(model.active.faces.get(v.created.faces[0])!.normal.y)).toBeCloseTo(1);
    expect(model.active.validate()).toEqual([]);
  });

  it('moves, rotates, scales, mirrors and flips groups', async () => {
    const { ok, model } = setup();
    await box(ok);
    const g = (await ok('make_group', { targets: { faces: [...model.active.faces.keys()] } })).group_id;
    const bounds = async () => (await ok('get_selection')).bounds;
    await ok('select', { groups: [g] });
    await ok('move', { vector: [100, 0, 0] });
    expect((await bounds()).min).toEqual([100, 0, 0]);
    await ok('rotate', { targets: { groups: [g] }, center: [100, 0, 0], axis: 'z', angle: 90 });
    expect((await bounds()).size).toEqual([10, 20, 5]);
    await ok('scale', { anchor: [100, 0, 0], factor: 2 });
    expect((await bounds()).size).toEqual([20, 40, 10]);
    const copy = await ok('mirror', { point: [0, 0, 0], normal: 'x', copy: true });
    expect(copy.created.groups).toHaveLength(1);
    expect(copy.new_groups[0]).toMatchObject({ watertight: true });
    expect(copy.new_groups[0].bounds.max[0]).toBeCloseTo(-80);
    const flipped = await ok('flip', { targets: { groups: [g] }, axis: 'z' });
    expect(flipped.changed).toBe(true);
    const moved = await ok('move', { targets: { groups: [g] }, vector: [0, 0, 50], copy: true });
    expect(moved.created.groups).toHaveLength(1);
    expect(model.active.instances.size).toBe(3);
  });

  it('move aligns a from point onto a to point (corner to corner)', async () => {
    const { ok, call, model } = setup();
    await box(ok);
    const a = (await ok('make_group', { targets: { faces: [...model.active.faces.keys()] } })).group_id;
    await box(ok, 20, 10, 5, [40.25, 13.5, 0]);
    const loose = [...model.active.faces.keys()];
    await ok('make_group', { targets: { faces: loose } });
    const r = await ok('move', { targets: { groups: [a] }, from: [20, 10, 5], to: [40.25, 13.5, 5] });
    expect(r.undo_name).toBe('Agent: move');
    const t = model.active.instances.get(a)!.transform;
    expect(t.apply(new Vec3(20, 10, 5)).distanceTo(new Vec3(40.25, 13.5, 5))).toBeLessThan(1e-9);
    expect((await call('move', { targets: { groups: [a] }, from: [0, 0, 0] })).error).toMatch(/from and to go together/);
    expect((await call('move', { targets: { groups: [a] }, from: [0, 0, 0], to: [1, 0, 0], vector: [1, 0, 0] })).error).toMatch(/either vector/);
    expect((await call('move', { targets: { groups: [a] } })).error).toMatch(/Give vector/);
  });

  it('groups, explodes, erases and selects', async () => {
    const { ok, model, host } = setup();
    await box(ok);
    expect((await ok('select', { mode: 'all' })).counts.faces).toBe(6);
    const g = await ok('make_group', { kind: 'component' });
    expect(model.definitions.get(model.active.instances.get(g.group_id)!.definition)!.kind).toBe('component');
    const ex = await ok('explode', { groups: [g.group_id] });
    expect(ex.removed.groups).toBe(1);
    expect(model.active.faces.size).toBe(6);
    const top = [...model.active.faces.values()].find((f) => f.normal.z > 0.9)!;
    await ok('select', { faces: [top.id] });
    expect(host.selection.faces.map((f) => f.id)).toEqual([top.id]);
    await ok('select', { mode: 'none' });
    expect(host.selection.isEmpty).toBe(true);
    const er = await ok('erase', { targets: { faces: [top.id] } });
    expect(er.removed.faces).toBe(1);
    expect(er.context.watertight).toBe(false);
  });

  it('subtracts a cylinder from a box (boolean) and fillets a group', async () => {
    const { ok, model } = setup();
    await box(ok, 20, 20, 10);
    const boxG = (await ok('make_group', { targets: { faces: [...model.active.faces.keys()] } })).group_id;
    const c = await ok('draw_circle', { center: [10, 10, -1], radius: 4, segments: 24 });
    // The circle faces up (its normal is z), so pull it up through the box.
    await ok('push_pull', { face: c.created.faces[0], distance: 12 });
    const loose = [...model.active.faces.keys()];
    const cyl = (await ok('make_group', { targets: { faces: loose } })).group_id;
    const r = await ok('boolean', { op: 'subtract', groups: [boxG, cyl] });
    expect(r.result_groups).toHaveLength(1);
    expect(r.undo_name).toBe('Agent: boolean');
    expect(r.valid).toBe(true);
    expect(r.new_groups[0].watertight).toBe(true);
    const hole = 24 * 0.5 * 4 * 4 * Math.sin((2 * Math.PI) / 24) * 10; // 24-gon area × height
    expect(r.volume).toBeCloseTo(4000 - hole, 1);
    expect(model.active.instances.size).toBe(1);

    const f = await ok('fillet', { kind: 'chamfer', size: 1, group: r.result_groups[0] });
    expect(f.valid).toBe(true);
    expect(f.volume_change).toBeLessThan(0);
    const def = model.definitions.get([...model.active.instances.values()][0]!.definition)!;
    expect(isWatertight(analyzeMesh(def.mesh))).toBe(true);
    await ok('undo');
    await ok('undo');
    expect(model.active.instances.size).toBe(2);
  });

  it('follow_me revolves a profile about an axis', async () => {
    const { ok, model } = setup();
    const r = await ok('draw_rectangle', { corner: [10, 0, 0], width: 5, height: 10, plane: 'xz' });
    const fm = await ok('follow_me', { profile_face: r.created.faces[0], axis: { point: [0, 0, 0], dir: [0, 0, 1], segments: 24 } });
    expect(fm.valid).toBe(true);
    expect(fm.undo_name).toBe('Agent: follow_me');
    const solid = analyzeMesh(model.active);
    expect(isWatertight(solid)).toBe(true);
    expect(Math.abs(solid.volume)).toBeGreaterThan(3000);
  });

  it('edit_context opens and closes groups; ids are per context', async () => {
    const { ok } = setup();
    await box(ok);
    await ok('select', { mode: 'all' });
    const g = (await ok('make_group', {})).group_id;
    const opened = await ok('edit_context', { action: 'enter', group_id: g });
    expect(opened.edit_context).toHaveLength(1);
    expect(opened.counts.faces).toBe(6);
    expect((await ok('get_status')).edit_context[0].group_id).toBe(g);
    expect((await ok('edit_context', { action: 'top' })).edit_context).toEqual([]);
  });
});

describe('agent colours', () => {
  it('list_palette is read-only and lists 32 colours', async () => {
    const { ok } = setup('read');
    const p = await ok('list_palette');
    expect(p.colours).toHaveLength(32);
    expect(p.colours[0]).toEqual({ id: 'white', name: 'White', hex: '#ffffff' });
    expect(p.finishes).toEqual(['matte', 'satin']);
  });

  it('paints faces, groups and the selection; clears with default; one undo step each', async () => {
    const { ok, model } = setup();
    await box(ok);
    const faces = [...model.active.faces.values()];
    const top = faces.find((f) => f.normal.z > 0.9)!;
    const side = faces.find((f) => f.normal.x > 0.9)!;

    const r = await ok('paint', { targets: { faces: [top.id] }, color: 'Sky Blue' });
    expect(r).toMatchObject({ material: 'sky-blue', painted: { faces: 1, groups: 0 }, undo_name: 'Agent: paint', valid: true });
    expect(top.material).toBe('sky-blue');
    await ok('paint', { targets: { faces: [side.id] }, color: 'red:satin' });
    expect(side.material).toBe('red:satin');
    await ok('paint', { targets: { faces: [side.id] }, color: 'red', finish: 'satin' });
    expect(model.undoName).toBe('Agent: paint');

    // get_geometry and get_selection show each face's own material.
    const geo = await ok('get_geometry');
    expect(geo.faces.find((f: Data) => f.id === top.id).material).toBe('sky-blue');
    expect(geo.faces.find((f: Data) => f.id === side.id).material).toBe('red:satin');
    expect(geo.faces.filter((f: Data) => f.material === null)).toHaveLength(4);
    expect(geo.inherited_material).toBeNull();
    await ok('select', { faces: [top.id] });
    expect((await ok('get_selection')).faces[0].material).toBe('sky-blue');

    // Clear with "default", then undo brings the colour back.
    expect((await ok('paint', { targets: 'selection', color: 'default' })).material).toBeNull();
    expect(top.material).toBeNull();
    await ok('undo');
    expect(model.active.faces.get(top.id)!.material).toBe('sky-blue');

    // A group: instance-level material, faces inside keep theirs.
    await ok('select', { mode: 'all' });
    const g = (await ok('make_group', {})).group_id;
    await ok('select', { groups: [g] });
    const pg = await ok('paint', { targets: 'selection', color: 'green' });
    expect(pg.painted).toEqual({ faces: 0, groups: 1 });
    expect(model.active.instances.get(g)!.material).toBe('green');
    expect((await ok('get_selection')).groups[0].material).toBe('green');
    const sum = await ok('get_model_summary');
    expect(sum.groups[0].material).toBe('green');
    expect(sum.materials).toEqual(
      expect.arrayContaining([
        { material: 'green', faces: 0, instances: 1 },
        { material: 'sky-blue', faces: 1, instances: 0 },
        { material: 'red:satin', faces: 1, instances: 0 },
      ]),
    );
    const inGroup = await ok('get_geometry', { group_id: g });
    expect(inGroup.inherited_material).toBe('green');
    expect(inGroup.faces.filter((f: Data) => f.material === 'sky-blue')).toHaveLength(1);

    // Painting again with the same colour changes nothing.
    expect((await ok('paint', { targets: { groups: [g] }, color: 'Green' })).changed).toBe(false);
  });

  it('rejects unknown colours, bad finishes, edge-only targets and read-only access', async () => {
    const { ok, call, model, setMode } = setup();
    await box(ok);
    const f = [...model.active.faces.values()][0]!;
    const e = [...model.active.edges.values()][0]!;
    const v = model.version;
    const bad = await call('paint', { targets: { faces: [f.id] }, color: 'chartreuse' });
    expect(bad.error).toMatch(/Unknown colour "chartreuse".*sky-blue/);
    expect((await call('paint', { targets: { faces: [f.id] }, color: 'red:glossy' })).error).toMatch(/Unknown finish/);
    expect((await call('paint', { targets: { faces: [f.id] }, color: 'red', finish: 'gloss' })).error).toMatch(/finish must be/);
    expect((await call('paint', { targets: { edges: [e.id] }, color: 'red' })).error).toMatch(/Edges have no colour/);
    expect((await call('paint', { targets: 'selection', color: 'red' })).error).toMatch(/Nothing is selected/);
    expect((await call('paint', { targets: { faces: [f.id] } })).error).toMatch(/color must be/);
    setMode('read');
    expect((await call('paint', { targets: { faces: [f.id] }, color: 'red' })).error).toMatch(/Read only/);
    expect(model.version).toBe(v);
    expect(f.material).toBeNull();
  });
});

describe('agent errors and access', () => {
  it('refuses edit tools in read-only mode, allows reads', async () => {
    const { call, model, setMode } = setup('read');
    const r = await call('draw_rectangle', { corner: [0, 0, 0], width: 1, height: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Read only/);
    expect(model.active.edges.size).toBe(0);
    expect((await call('get_model_summary')).ok).toBe(true);
    setMode('off');
    expect((await call('get_status')).error).toMatch(/off/);
  });

  it('bad ids and arguments give plain errors and change nothing', async () => {
    const { call, model, ok, log } = setup();
    await ok('draw_rectangle', { corner: [0, 0, 0], width: 10, height: 10 });
    const v = model.version;
    expect((await call('push_pull', { face: 9999, distance: 5 })).error).toBe('There is no face 9999 in the current edit context.');
    expect((await call('move', { targets: { edges: [4242] }, vector: [1, 0, 0] })).error).toMatch(/edge 4242/);
    expect((await call('draw_rectangle', { corner: 'here', width: 1, height: 1 })).error).toMatch(/corner must be \[x, y, z\]/);
    expect((await call('draw_circle', { center: [0, 0, 0], radius: -1 })).error).toMatch(/more than 0/);
    expect((await call('move', { vector: [1, 0, 0] })).error).toMatch(/Nothing is selected/);
    expect((await call('boolean', { op: 'union', groups: [1] })).error).toMatch(/no group\/component 1|two or more/);
    expect((await call('nope')).error).toBe('Unknown tool nope.');
    expect((await call('draw_arc', { start: [0, 0, 0], mid: [1, 0, 0], end: [2, 0, 0] })).error).toMatch(/in a line/);
    expect(model.version).toBe(v);
    expect(model.undoName).toBe('Agent: draw_rectangle');
    expect(log.filter((e) => !e.ok).length).toBe(8);
  });

  it('refuses booleans on bodies that are not solid', async () => {
    const { call, ok } = setup();
    await ok('draw_rectangle', { corner: [0, 0, 0], width: 10, height: 10 });
    const a = (await ok('make_group', { targets: { faces: [] , edges: [] }, kind: 'group' }).catch(() => null)) ?? null;
    expect(a).toBeNull(); // empty targets are an error
    await ok('select', { mode: 'all' });
    const g1 = (await ok('make_group')).group_id;
    await ok('draw_rectangle', { corner: [20, 0, 0], width: 10, height: 10 });
    await ok('select', { mode: 'all' });
    await ok('select', { mode: 'remove', groups: [g1] });
    const g2 = (await ok('make_group')).group_id;
    const r = await call('boolean', { op: 'union', groups: [g1, g2] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/closed solids/);
  });

  it('rate limits calls', async () => {
    const lim = new RateLimiter(3, 5);
    expect([0, 1, 2, 3].map((t) => lim.allow(1000 + t))).toEqual([true, true, true, false]);
    expect(lim.allow(2500)).toBe(true);
    expect(lim.allow(2501)).toBe(true);
    expect(lim.allow(4000)).toBe(false); // 5 in the last minute
  });

  it('every handler has a known access level', () => {
    for (const [name, h] of Object.entries(HANDLERS)) expect(['read', 'edit'], name).toContain(h.access);
  });
});

describe('agent outliner tools', () => {
  it('list_outliner, rename, make_unique and set_visibility with paths, as undo steps', async () => {
    const { ok, call, model, setMode } = setup();
    await box(ok);
    await ok('select', { mode: 'all' });
    const comp = await ok('make_group', { kind: 'component', name: 'Peg' });
    const id = comp.group_id as number;
    const copy = await ok('move', { targets: { groups: [id] }, vector: [30, 0, 0], copy: true });
    const copyId = copy.created.groups[0] as number;
    const outer = await ok('make_group', { targets: { groups: [copyId] }, kind: 'group', name: 'Holder' });

    const list = await ok('list_outliner');
    expect(list.count).toBe(3);
    const holder = list.tree.find((n: Data) => n.definition_name === 'Holder');
    const inner = holder.children[0];
    expect(inner).toMatchObject({ kind: 'component', definition_name: 'Peg', instance_count: 2, path: [outer.group_id, inner.id], hidden: false, locked: false });

    // Rename the definition through the nested path: both copies show it.
    const r = await ok('rename', { path: inner.path, name: 'Dowel' });
    expect(r.undo_name).toBe('Agent: rename');
    expect((await ok('list_outliner')).tree.find((n: Data) => n.id === id).definition_name).toBe('Dowel');
    await ok('rename', { group_id: id, name: 'Left', target: 'instance' });
    expect(model.mesh.instances.get(id)!.name).toBe('Left');

    // Make Unique on the nested copy.
    const u = await ok('make_unique', { path: inner.path });
    expect(u.definition_name).toBe('Dowel #2');
    expect(model.instanceCount(u.definition)).toBe(1);
    expect((await ok('make_unique', { path: inner.path })).message).toMatch(/Already unique/);
    expect((await call('make_unique', { group_id: outer.group_id })).error).toMatch(/groups are always unique/);

    // Hide and lock; a locked group refuses edits with a plain message.
    await ok('set_visibility', { paths: [[id], inner.path], visible: false });
    expect(model.mesh.instances.get(id)!.hidden).toBe(true);
    await ok('set_visibility', { group_id: id, visible: true, locked: true });
    const moved = await call('move', { targets: { groups: [id] }, vector: [0, 5, 0] });
    expect(moved.ok).toBe(false);
    expect(moved.error).toMatch(/locked.*set_visibility/);
    expect((await call('edit_context', { action: 'enter', group_id: id })).error).toMatch(/locked/);
    expect((await call('rename', { path: [999], name: 'x' })).error).toMatch(/no group\/component at path/);

    // Undo walks back the visibility step.
    await ok('undo');
    expect(model.mesh.instances.get(id)!.locked).toBeUndefined();
    expect(model.mesh.instances.get(id)!.hidden).toBe(true);

    // Read only: list works, the edits are refused.
    setMode('read');
    expect((await call('list_outliner')).ok).toBe(true);
    for (const tool of ['rename', 'make_unique', 'set_visibility']) expect((await call(tool, { group_id: id, name: 'x', visible: true })).ok).toBe(false);
  });
});

describe('agent clipboard tools', () => {
  it('copy_selection / paste / cut_selection, with undo names and read-only rules', async () => {
    const { ok, call, model, host, setMode } = setup();
    await box(ok);
    const m = model.active;
    const all = { faces: [...m.faces.keys()], edges: [...m.edges.keys()] };
    const group = await ok('make_group', { targets: all, kind: 'component', name: 'Block' });
    const id = group.group_id as number;

    // Read only: copy works, cut and paste are refused.
    setMode('read');
    const copied = await ok('copy_selection', { targets: { groups: [id] } });
    expect(copied.clipboard).toBe('1 component');
    expect(copied.clipboard_corner).toEqual([0, 0, 0]);
    expect((await call('paste', { offset: [30, 0, 0] })).ok).toBe(false);
    expect((await call('cut_selection', { targets: { groups: [id] } })).ok).toBe(false);
    expect(model.undoName).toBe('Agent: make_group');

    setMode('edit');
    const pasted = await ok('paste', { offset: [30, 0, 0] });
    expect(model.undoName).toBe('Agent: paste');
    const copyId = pasted.pasted.groups[0] as number;
    const copy = model.active.instances.get(copyId)!;
    expect(copy.definition).toBe(model.active.instances.get(id)!.definition);
    expect(copy.transform.apply({ x: 0, y: 0, z: 0 }).x).toBeCloseTo(30, 9);
    expect(host.selection.instances.map((i) => i.id)).toEqual([copyId]);

    const unique = await ok('paste', { at: [0, 40, 0], unique: true });
    const u = model.active.instances.get(unique.pasted.groups[0])!;
    expect(u.definition).not.toBe(copy.definition);
    expect(u.transform.apply({ x: 0, y: 0, z: 0 }).y).toBeCloseTo(40, 9);
    expect((await call('paste', { at: [0, 0, 0], offset: [1, 0, 0] })).error).toMatch(/not both/);

    // Cut: one undo step; undo brings the original back.
    await ok('cut_selection', { targets: { groups: [id] } });
    expect(model.undoName).toBe('Agent: cut_selection');
    expect(model.active.instances.has(id)).toBe(false);
    await ok('undo');
    expect(model.active.instances.has(id)).toBe(true);

    // Locked: cut is refused and nothing changes.
    await ok('set_visibility', { group_id: id, locked: true });
    const refused = await call('cut_selection', { targets: { groups: [id] } });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/locked/);
    expect(model.active.instances.has(id)).toBe(true);
  });
});
