import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Selection } from '../app/Selection';
import { Transform } from '../core/affine';
import { circlePoints, drawCurve } from '../core/curves';
import { makeGroup } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import { Model } from '../core/Model';
import { drawPolyline } from '../core/ops';
import { pushPull } from '../core/pushpull';
import { buildForeignGeometry, snapExclusion } from '../core/scene';
import { InferenceEngine, viewFromCamera } from '../inference/InferenceEngine';
import { CameraController } from '../viewport/CameraController';
import type { Viewport } from '../viewport/Viewport';
import { MoveTool, parseMoveInput } from './MoveTool';
import type { ToolContext, ToolPointerEvent } from './Tool';

// Move by aligning features: click 1 snaps the "from" point on the selection, click 2
// snaps the "to" point on other geometry, and the selection moves by exactly to − from.
// Driven through the real MoveTool and InferenceEngine with a headless view.

const W = 1000;
const H = 800;
const EXACT = 1e-6;

/** A size³ cube as loose geometry with its low corner at `at`. */
function cube(m: Mesh, size: number, at = Vec3.ZERO): void {
  const p = (x: number, y: number) => new Vec3(at.x + x, at.y + y, at.z);
  drawPolyline(m, [p(0, 0), p(size, 0), p(size, size), p(0, size)], true);
  const inside = (v: { pos: Vec3 }) => Math.abs(v.pos.z - at.z) < 1e-9 && v.pos.x >= at.x - 1e-9 && v.pos.x <= at.x + size + 1e-9 && v.pos.y >= at.y - 1e-9 && v.pos.y <= at.y + size + 1e-9;
  const base = [...m.faces.values()].find((f) => Math.abs(f.normal.z) > 0.9 && f.vertices.every(inside))!;
  pushPull(m, base, base.normal.z < 0 ? -size : size);
}

/** Adds a size³ cube group (drawn at the origin, so its local frame is the cube's) placed with `t`. */
function cubeGroup(model: Model, size: number, t: Transform = Transform.IDENTITY, kind: 'group' | 'component' = 'group'): Instance {
  return model.transact('Cube', (m, mdl) => {
    const before = new Set(m.faces.keys());
    cube(m, size);
    const inst = makeGroup(mdl, m, [...m.faces.values()].filter((f) => !before.has(f.id)), [], [], kind)!;
    inst.transform = t;
    return inst;
  });
}

function world(model: Model, inst: Instance, local: Vec3): Vec3 {
  // The instance's world transform: its own, times its parents' (found by walking the model).
  let found: Transform | null = null;
  model.traverse((_m, toWorld, path) => {
    const last = path[path.length - 1];
    if (last && last.id === inst.id && !found) found = toWorld;
  });
  return (found ?? inst.transform).apply(local);
}

function harness(model: Model) {
  const camera = new CameraController();
  camera.setSize(W, H);
  camera.lookAt(new THREE.Vector3(120, -150, 160), new THREE.Vector3(20, 10, 0));
  camera.updateClipping(new THREE.Sphere(new THREE.Vector3(), 500));
  const inference = new InferenceEngine(() => ({ active: model.active, foreign: buildForeignGeometry(model) }), viewFromCamera(camera, () => ({ width: W, height: H })));
  const raycaster = new THREE.Raycaster();
  const viewport = {
    ray(ndc: THREE.Vector2) {
      raycaster.setFromCamera(ndc, camera.camera);
      return raycaster.ray.clone();
    },
    get size() {
      return { width: W, height: H };
    },
  } as unknown as Viewport;
  const selection = new Selection(model);
  const status: string[] = [];
  const ctx: ToolContext = {
    model,
    viewport,
    camera,
    inference,
    selection,
    format: { unit: 'mm', precision: 2 },
    highlight: () => {},
    facing: () => new Vec3(0, 0, 1),
    setStatus: (t) => status.push(t),
    setMeasurement: () => {},
    setCursor: () => {},
  };
  const tool = new MoveTool();
  tool.activate(ctx);
  /** A pointer event with the cursor over a world point (plus a few pixels). */
  const ev = (p: Vec3, button = -1, dx = 0, dy = 0): ToolPointerEvent => {
    const v = new THREE.Vector3(p.x, p.y, p.z).project(camera.camera);
    const x = ((v.x + 1) / 2) * W + dx;
    const y = ((1 - v.y) / 2) * H + dy;
    const ndc = new THREE.Vector2((x / W) * 2 - 1, -(y / H) * 2 + 1);
    return { x, y, ndc, ray: viewport.ray(ndc), button, clicks: 1, shiftKey: false, ctrlKey: false, altKey: false };
  };
  /** Moves the cursor near a world point and clicks there (snapping as a user would, 2 px off). */
  const click = (p: Vec3) => {
    tool.pointerMove(ev(p, -1, 2, -2));
    tool.pointerDown(ev(p, 0, 2, -2));
    tool.pointerUp(ev(p, 0, 2, -2));
  };
  const hover = (p: Vec3, dx = 2, dy = -2) => tool.pointerMove(ev(p, -1, dx, dy));
  return { tool, ctx, selection, status, inference, click, hover, ev };
}

describe('Move from point to point', () => {
  it('lines up a cube corner exactly on the corner of a rotated cube', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    // B: rotated 30° about Z and placed at awkward coordinates, so its corners are irrational.
    const tb = Transform.translation(new Vec3(37.3, 12.9, 4.1)).multiply(Transform.rotation(Vec3.ZERO, Vec3.Z, Math.PI / 6));
    const b = cubeGroup(model, 10, tb);
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    const fromA = new Vec3(10, 0, 10);
    const toB = world(model, b, new Vec3(0, 0, 10));
    const undoDepth = model.undoName;
    h.click(fromA);
    h.click(toB);
    const moved = model.active.instances.get(a.id)!;
    expect(world(model, moved, new Vec3(10, 0, 10)).distanceTo(toB)).toBeLessThan(EXACT);
    expect(model.undoName).toBe('Move');
    model.undo();
    expect(model.undoName).toBe(undoDepth);
    expect(model.active.instances.get(a.id)!.transform.isIdentity()).toBe(true);
  });

  it('moves an edge midpoint onto the centre of a circle on another part', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    const b = cubeGroup(model, 20, Transform.translation(new Vec3(30, 15, 0)));
    // A circle on B's top face (inside B's definition): its centre is a snap point.
    const centreLocal = new Vec3(10, 10, 20);
    model.transact('Circle', (_m, mdl) => {
      const def = mdl.definitions.get(b.definition)!;
      drawCurve(def.mesh, circlePoints(centreLocal, Vec3.Z, 4, 24), true, { kind: 'circle', center: centreLocal, normal: Vec3.Z, radius: 4 });
    }, { scope: 'all' });
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    const mid = new Vec3(5, 0, 10); // midpoint of A's front top edge
    const centre = world(model, b, centreLocal);
    h.click(mid);
    h.click(centre);
    expect(world(model, model.active.instances.get(a.id)!, new Vec3(5, 0, 10)).distanceTo(centre)).toBeLessThan(EXACT);
  });

  it('moves a component instance with a non-identity transform by its world corner', () => {
    const model = new Model();
    const ta = Transform.translation(new Vec3(-5, -20, 0)).multiply(Transform.rotation(Vec3.ZERO, Vec3.Z, 0.4)).multiply(Transform.scaling(Vec3.ZERO, new Vec3(1.5, 1, 0.75)));
    const a = cubeGroup(model, 10, ta, 'component');
    const b = cubeGroup(model, 10, Transform.translation(new Vec3(30.123, 20.456, 0)));
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    const fromA = world(model, a, new Vec3(10, 10, 10));
    const toB = world(model, b, new Vec3(0, 10, 10));
    h.click(fromA);
    h.click(toB);
    expect(world(model, model.active.instances.get(a.id)!, new Vec3(10, 10, 10)).distanceTo(toB)).toBeLessThan(EXACT);
  });

  it('snaps onto a vertex of a group nested in another group', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    const inner = cubeGroup(model, 8, Transform.rotation(Vec3.ZERO, Vec3.Z, 0.3));
    // Wrap the inner cube group in an outer group, then place the outer one.
    const outer = model.transact('Wrap', (m, mdl) => makeGroup(mdl, m, [], [], [m.instances.get(inner.id)!], 'group')!);
    model.transact('Place', (m) => {
      m.instances.get(outer.id)!.transform = Transform.translation(new Vec3(31.7, 9.3, 2.2)).multiply(Transform.rotation(Vec3.ZERO, Vec3.Z, 0.2));
    });
    const innerInst = model.definitions.get(model.active.instances.get(outer.id)!.definition)!.mesh.instances.values().next().value!;
    const target = world(model, innerInst, new Vec3(0, 0, 8));
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    h.click(new Vec3(10, 0, 10));
    h.click(target);
    expect(world(model, model.active.instances.get(a.id)!, new Vec3(10, 0, 10)).distanceTo(target)).toBeLessThan(EXACT);
  });

  it('moves loose geometry inside an open group onto a corner outside it', () => {
    const model = new Model();
    const g = cubeGroup(model, 10, Transform.translation(new Vec3(0, 0, 0)).multiply(Transform.rotation(Vec3.ZERO, Vec3.Z, 0.1)));
    const b = cubeGroup(model, 10, Transform.translation(new Vec3(33.3, 11.1, 0)));
    model.enter(g.id);
    const h = harness(model);
    // Edit context: the open group's geometry is in world coordinates.
    const m = model.active;
    h.selection.set([...m.faces.values(), ...m.edges.values()]);
    const fromA = Transform.rotation(Vec3.ZERO, Vec3.Z, 0.1).apply(new Vec3(10, 0, 10));
    const toB = world(model, b, new Vec3(0, 0, 10));
    h.click(fromA);
    h.click(toB);
    expect(model.undoName).toBe('Move');
    const landed = [...model.active.vertices.values()].some((v) => v.pos.distanceTo(toB) < EXACT);
    expect(landed).toBe(true);
    // B (outside the context) didn't move, and the group's geometry stayed in its own definition.
    model.exitAll();
    expect(model.active.instances.get(b.id)!.transform.apply(Vec3.ZERO).distanceTo(new Vec3(33.3, 11.1, 0))).toBeLessThan(EXACT);
    expect(model.active.instances.size).toBe(2);
  });

  it('leaves the moving selection out of snapping, so it cannot snap to itself', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    cubeGroup(model, 10, Transform.translation(new Vec3(40, 0, 0)));
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    h.click(new Vec3(10, 0, 10));
    // Hover another corner of A's original position: no endpoint there any more.
    const other = new Vec3(0, 10, 10);
    h.hover(other);
    const cur = (h.tool as unknown as { current: { kind: string; point: Vec3 } }).current;
    expect(cur.kind === 'endpoint' && cur.point.distanceTo(other) < 1e-9).toBe(false);
    // While copying, the original stays put and may be snapped to.
    h.tool.keyDown(key('Control'));
    h.tool.keyUp(key('Control'));
    h.hover(other);
    const copying = (h.tool as unknown as { current: { kind: string; point: Vec3 } }).current;
    expect(copying.kind).toBe('endpoint');
    expect(copying.point.distanceTo(other)).toBeLessThan(1e-9);
  });

  it('exclusion drops loose geometry touching the moving vertices, and moving instances', () => {
    const model = new Model();
    const g = cubeGroup(model, 5, Transform.translation(new Vec3(0, 40, 0)));
    model.transact('Cubes', (m) => {
      cube(m, 10, new Vec3(100, 0, 0));
      cube(m, 10, new Vec3(130, 0, 0));
    });
    const m = model.active;
    const moving = [...m.vertices.values()].filter((v) => v.pos.x < 120);
    const ex = snapExclusion(m, moving, [g.id]);
    expect(ex.active.vertices.size).toBe(8);
    expect(ex.active.faces.size).toBe(6);
    expect([...ex.active.vertices.values()].every((v) => v.pos.x >= 130)).toBe(true);
    expect(ex.owners.has(g.id)).toBe(true);
    // Nothing moving: the active mesh itself is used, uncopied.
    expect(snapExclusion(m, [], []).active === m).toBe(true);
  });

  it('typed distance and vector after the from point, and Esc cancels', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    const h = harness(model);
    const inst = () => model.active.instances.get(a.id)!;
    h.selection.set([inst()]);
    // A vector.
    h.click(new Vec3(10, 0, 10));
    h.hover(new Vec3(25, 0, 10), 0, 0);
    h.tool.enterMeasurement('10,20,5');
    expect(inst().transform.apply(Vec3.ZERO).distanceTo(new Vec3(10, 20, 5))).toBeLessThan(EXACT);
    // A distance along the cursor direction (locked to the red axis with →).
    h.click(new Vec3(20, 20, 15));
    h.tool.keyDown(key('ArrowRight'));
    h.hover(new Vec3(45, 20, 15), 0, 0);
    h.tool.enterMeasurement('25');
    expect(inst().transform.apply(Vec3.ZERO).distanceTo(new Vec3(35, 20, 5))).toBeLessThan(EXACT);
    // An absolute point for the from point.
    h.click(new Vec3(45, 20, 15));
    h.tool.enterMeasurement('[0,0,10]');
    expect(inst().transform.apply(Vec3.ZERO).distanceTo(new Vec3(-10, 0, 0))).toBeLessThan(EXACT);
    // Esc after the from point: nothing changes, no undo step, the selection stays.
    const undoName = model.undoName;
    const before = inst().transform.toArray().join();
    h.click(new Vec3(0, 0, 10));
    h.hover(new Vec3(30, 30, 0));
    h.tool.cancel();
    expect(inst().transform.toArray().join()).toBe(before);
    expect(model.undoName).toBe(undoName);
    expect(model.previewing).toBe(false);
    expect(h.selection.instances.map((i) => i.id)).toEqual([a.id]);
    // Each move was one undo step named Move.
    expect(model.undo()).toBe('Move');
    expect(inst().transform.apply(Vec3.ZERO).distanceTo(new Vec3(35, 20, 5))).toBeLessThan(EXACT);
  });

  it('refuses to move a locked group with a status message', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    model.transact('Lock', (m) => (m.instances.get(a.id)!.locked = true), { allowLocked: true });
    const h = harness(model);
    h.selection.set([model.active.instances.get(a.id)!]);
    h.click(new Vec3(10, 0, 10));
    expect(h.status[h.status.length - 1]).toMatch(/locked/);
    expect(model.previewing).toBe(false);
  });

  it('with nothing selected, click 1 moves what is under the cursor', () => {
    const model = new Model();
    const a = cubeGroup(model, 10);
    const h = harness(model);
    h.click(new Vec3(10, 0, 10));
    h.tool.enterMeasurement('0,0,7');
    expect(model.active.instances.get(a.id)!.transform.apply(Vec3.ZERO).distanceTo(new Vec3(0, 0, 7))).toBeLessThan(EXACT);
  });
});

describe('parseMoveInput', () => {
  it('reads distances, vectors and points', () => {
    expect(parseMoveInput('25', 'mm')).toEqual({ kind: 'distance', length: 25 });
    expect(parseMoveInput('2.5cm', 'mm')).toEqual({ kind: 'distance', length: 25 });
    const v = parseMoveInput('10,20,5', 'mm');
    expect(v?.kind === 'vector' && v.vector.equals(new Vec3(10, 20, 5))).toBe(true);
    const r = parseMoveInput('<1cm, ,-5>', 'mm');
    expect(r?.kind === 'vector' && r.vector.equals(new Vec3(10, 0, -5))).toBe(true);
    const p = parseMoveInput('[0;0;1in]', 'mm');
    expect(p?.kind === 'point' && p.point.equals(new Vec3(0, 0, 25.4))).toBe(true);
    expect(parseMoveInput('10,20', 'mm')).toBeNull();
    expect(parseMoveInput('abc', 'mm')).toBeNull();
  });
});

/** Just enough of a KeyboardEvent for the tool's key handling in Node. */
function key(k: string): KeyboardEvent {
  return { key: k, repeat: false, ctrlKey: k === 'Control', shiftKey: false, altKey: false, metaKey: false } as KeyboardEvent;
}
