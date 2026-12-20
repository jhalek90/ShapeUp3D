import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { arcAround, arcPoints, drawCurve } from '../core/curves';
import { makeGroup } from '../core/groups';
import { buildFromTriangles } from '../core/importMesh';
import { Vec3 } from '../core/math';
import { Model } from '../core/Model';
import { pushPull } from '../core/pushpull';
import { buildForeignGeometry } from '../core/scene';
import { modelTriangles } from '../core/solid';
import { Mesh } from '../core/Mesh';
import { drawPolyline, drawSegments } from '../core/ops';
import { CameraController } from '../viewport/CameraController';
import { InferenceLocks } from '../tools/locks';
import { AXIS_DIRS, InferenceEngine, viewFromCamera, type InferenceQuery } from './InferenceEngine';

const W = 1000;
const H = 800;

function setup(build: (mesh: Mesh) => void, view: 'top' | 'iso' = 'iso') {
  const mesh = new Mesh();
  build(mesh);
  const camera = new CameraController();
  camera.setSize(W, H);
  camera.lookAt(new THREE.Vector3(120, -150, 160), new THREE.Vector3(5, 5, 0));
  if (view === 'top') camera.setStandardView('top', false);
  camera.updateClipping(new THREE.Sphere(new THREE.Vector3(), 500));
  const engine = new InferenceEngine(() => ({ active: mesh }), viewFromCamera(camera, () => ({ width: W, height: H })));

  /** Query with the cursor over a world point, offset by some pixels. */
  const at = (p: Vec3, dx = 0, dy = 0, extra: Partial<InferenceQuery> = {}) => {
    const ndc = new THREE.Vector3(p.x, p.y, p.z).project(camera.camera);
    const x = ((ndc.x + 1) / 2) * W + dx;
    const y = ((1 - ndc.y) / 2) * H + dy;
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2((x / W) * 2 - 1, -(y / H) * 2 + 1), camera.camera);
    return engine.infer({ x, y, ray: rc.ray, ...extra });
  };
  return { mesh, engine, camera, at };
}

const square = (m: Mesh) => drawPolyline(m, [new Vec3(0, 0, 0), new Vec3(10, 0, 0), new Vec3(10, 10, 0), new Vec3(0, 10, 0)], true);

describe('InferenceEngine', () => {
  it('snaps to an endpoint near the cursor', () => {
    const { at } = setup(square);
    const r = at(new Vec3(10, 10, 0), 4, -3);
    expect(r.kind).toBe('endpoint');
    expect(r.point.equals(new Vec3(10, 10, 0))).toBe(true);
  });

  it('snaps to a midpoint', () => {
    const { at } = setup(square);
    const r = at(new Vec3(5, 0, 0), 2, 2);
    expect(r.kind).toBe('midpoint');
    expect(r.point.equals(new Vec3(5, 0, 0))).toBe(true);
  });

  it('snaps onto an edge between its points', () => {
    const { at } = setup((m) => drawSegments(m, [[new Vec3(10, -40, 0), new Vec3(10, 60, 0)]]));
    const r = at(new Vec3(10, 30, 0), 2, 0);
    expect(r.kind).toBe('on-edge');
    expect(r.point.x).toBeCloseTo(10, 6);
    expect(r.point.z).toBeCloseTo(0, 6);
  });

  it('reports a point on a face', () => {
    const { at } = setup(square);
    const r = at(new Vec3(4, 6, 0));
    expect(r.kind).toBe('on-face');
    expect(r.point.distanceTo(new Vec3(4, 6, 0))).toBeLessThan(1e-6);
  });

  it('snaps to the origin', () => {
    const { at } = setup(() => {});
    expect(at(new Vec3(0, 0, 0), 3, 3).kind).toBe('origin');
  });

  it('falls back to a free point on the ground', () => {
    const { at } = setup(() => {});
    const r = at(new Vec3(40, 70, 0));
    expect(r.kind).toBe('free');
    expect(r.point.distanceTo(new Vec3(40, 70, 0))).toBeLessThan(1e-6);
  });

  it('ignores points hidden behind a face', () => {
    const { at } = setup((m) => {
      drawPolyline(m, [new Vec3(0, 0, 10), new Vec3(10, 0, 10), new Vec3(10, 10, 10), new Vec3(0, 10, 10)], true);
      drawSegments(m, [[new Vec3(5, 5, 0), new Vec3(30, 5, 0)]]);
    }, 'top');
    const r = at(new Vec3(5, 5, 0));
    expect(r.kind).toBe('on-face');
    expect(r.point.z).toBeCloseTo(10, 6);
  });

  it('infers an axis direction from the start point', () => {
    const { at } = setup(() => {});
    const from = new Vec3(20, 20, 0);
    // Cursor a few pixels off the red axis line through the start point.
    const r = at(new Vec3(50, 20, 0), 0, 4, { from });
    expect(r.kind).toBe('axis');
    expect(r.axis).toBe('x');
    expect(r.point.y).toBeCloseTo(20, 6);
    expect(r.point.z).toBeCloseTo(0, 6);
  });

  it('infers the blue axis upward from the start point', () => {
    const { at } = setup(() => {});
    const from = new Vec3(20, 20, 0);
    const r = at(new Vec3(20, 20, 30), 3, 0, { from });
    expect(r.axis).toBe('z');
    expect(r.point.x).toBeCloseTo(20, 6);
    expect(r.point.z).toBeGreaterThan(20);
  });

  it('a line lock constrains the point and projects snapped points onto it', () => {
    const { at } = setup((m) => drawSegments(m, [[new Vec3(40, 0, 25), new Vec3(40, 10, 25)]]));
    const from = new Vec3(0, 0, 0);
    const lock = { kind: 'line' as const, origin: from, dir: AXIS_DIRS.z, axis: 'z' as const, tooltip: 'On Blue Axis' };
    // Hovering an endpoint elsewhere picks up its height.
    const r = at(new Vec3(40, 0, 25), 0, 0, { from, lock });
    expect(r.kind).toBe('axis');
    expect(r.point.x).toBeCloseTo(0, 6);
    expect(r.point.y).toBeCloseTo(0, 6);
    expect(r.point.z).toBeCloseTo(25, 6);
    expect(r.ref?.equals(new Vec3(40, 0, 25))).toBe(true);
  });
});

describe('InferenceEngine visibility', () => {
  it('snaps to edges of the face under the cursor', () => {
    // A vertical wall seen at an angle: its bottom edge must win over "On Face".
    const { at } = setup((m) =>
      drawPolyline(m, [new Vec3(0, 0, 0), new Vec3(80, 0, 0), new Vec3(80, 0, 40), new Vec3(0, 0, 40)], true, { facing: new Vec3(0, -1, 0) }),
    );
    const r = at(new Vec3(40, 0, 0), 0, -2);
    expect(r.kind === 'on-edge' || r.kind === 'midpoint').toBe(true);
    expect(r.point.z).toBeCloseTo(0, 6);
  });
});

describe('InferenceEngine intersections and locked lines', () => {
  it('snaps to where an edge passes through a face', () => {
    const { at } = setup((m) => {
      drawPolyline(m, [new Vec3(0, 0, 0), new Vec3(60, 0, 0), new Vec3(60, 60, 0), new Vec3(0, 60, 0)], true);
      // A post through the floor, not drawn into it.
      m.addEdge(m.addVertex(new Vec3(30, 30, -10)), m.addVertex(new Vec3(30, 30, 30)));
    });
    const r = at(new Vec3(30, 30, 0), 3, 2);
    expect(r.kind).toBe('intersection');
    expect(r.point.distanceTo(new Vec3(30, 30, 0))).toBeLessThan(1e-9);
  });

  it('snaps to where two edges cross', () => {
    const { at } = setup((m) => {
      m.addEdge(m.addVertex(new Vec3(0, 20, 0)), m.addVertex(new Vec3(60, 20, 0)));
      m.addEdge(m.addVertex(new Vec3(25, 0, 0)), m.addVertex(new Vec3(25, 50, 0)));
    });
    const r = at(new Vec3(25, 20, 0), -3, 2);
    expect(r.kind).toBe('intersection');
    expect(r.point.distanceTo(new Vec3(25, 20, 0))).toBeLessThan(1e-9);
  });

  it('a locked line stops exactly where it meets a hovered edge', () => {
    const { at } = setup((m) => drawSegments(m, [[new Vec3(40, -20, 0), new Vec3(40, 30, 0)]]));
    const from = new Vec3(0, 0, 0);
    const lock = { kind: 'line' as const, origin: from, dir: AXIS_DIRS.x, axis: 'x' as const, tooltip: 'On Red Axis' };
    const r = at(new Vec3(40, 18, 0), 2, 0, { from, lock });
    expect(r.point.distanceTo(new Vec3(40, 0, 0))).toBeLessThan(1e-9);
    expect(r.refTooltip).toBe('On Edge');
  });

  it('a locked line stops exactly where it pierces a hovered face', () => {
    const { at } = setup((m) =>
      drawPolyline(m, [new Vec3(-10, -10, 25), new Vec3(30, -10, 25), new Vec3(30, 30, 25), new Vec3(-10, 30, 25)], true, { facing: Vec3.Z }),
    );
    const from = new Vec3(5, 5, 0);
    const lock = { kind: 'line' as const, origin: from, dir: AXIS_DIRS.z, axis: 'z' as const, tooltip: 'On Blue Axis' };
    // Cursor somewhere else on the face, away from its edges.
    const r = at(new Vec3(18, 12, 25), 0, 0, { from, lock });
    expect(r.point.distanceTo(new Vec3(5, 5, 25))).toBeLessThan(1e-9);
    expect(r.refTooltip).toBe('On Face');
  });
});

describe('InferenceEngine guides', () => {
  it('snaps to guide points and guide lines', () => {
    const { at } = setup((m) => {
      m.addGuidePoint(new Vec3(30, 30, 0));
      m.addGuideLine(new Vec3(0, 60, 0), Vec3.X);
    });
    expect(at(new Vec3(30, 30, 0), 3, 2).kind).toBe('guide-point');
    const onLine = at(new Vec3(-40, 60, 0), 0, 3);
    expect(onLine.kind).toBe('on-guide');
    expect(onLine.point.y).toBeCloseTo(60, 6);
  });

  it('snaps to where a guide crosses an edge', () => {
    const { at } = setup((m) => {
      m.addGuideLine(new Vec3(0, 25, 0), Vec3.X);
      drawSegments(m, [[new Vec3(40, 0, 0), new Vec3(40, 80, 0)]]);
    });
    const r = at(new Vec3(40, 25, 0), 2, -2);
    expect(r.kind).toBe('intersection');
    expect(r.point.distanceTo(new Vec3(40, 25, 0))).toBeLessThan(1e-9);
  });

  it('snaps to where two guides cross', () => {
    const { at } = setup((m) => {
      m.addGuideLine(new Vec3(0, 25, 0), Vec3.X);
      m.addGuideLine(new Vec3(15, 0, 0), Vec3.Y);
    });
    const r = at(new Vec3(15, 25, 0), -2, 2);
    expect(r.kind).toBe('intersection');
    expect(r.point.distanceTo(new Vec3(15, 25, 0))).toBeLessThan(1e-9);
  });
});

describe('InferenceEngine in Top view', () => {
  it('does not snap to the blue axis (pointing at the viewer) near the origin', () => {
    const { at, camera } = setup(() => {}, 'top');
    // Like the default grid view: looking down at the middle of the build plate, origin off-centre.
    camera.lookAt(new THREE.Vector3(125, 125, 500), new THREE.Vector3(125, 125, 0));
    camera.setStandardView('top', false);
    camera.updateClipping(new THREE.Sphere(new THREE.Vector3(125, 125, 0), 300));
    for (const [x, y] of [[8, 8], [3, 6], [15, 4]] as const) {
      const r = at(new Vec3(x, y, 0));
      expect(r.point.z).toBeCloseTo(0, 6);
      expect(r.axis).not.toBe('z');
    }
  });

  it('does not infer blue from a start point in Top view', () => {
    const { at } = setup(() => {}, 'top');
    const r = at(new Vec3(22, 21, 0), 0, 0, { from: new Vec3(20, 20, 0) });
    expect(r.axis).not.toBe('z');
    expect(r.point.z).toBeCloseTo(0, 6);
  });
});

describe('InferenceEngine parallel / perpendicular (magenta)', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);
  /** An oblique reference edge on the ground, hovered first (not at its midpoint). */
  const oblique = (m: Mesh) => drawSegments(m, [[p(0, 0), p(30, 20)]]);
  const d = p(30, 20).normalize();
  const perp = d.cross(Vec3.Z).normalize();
  const from = p(60, -20);

  it('infers a line parallel to the last edge hovered', () => {
    const { at } = setup(oblique);
    expect(at(p(10, 20 / 3), 1, 0).kind).toBe('on-edge');
    const r = at(from.addScaled(d, 25), 0, 3, { from });
    expect(r.kind).toBe('parallel');
    expect(r.tooltip).toBe('Parallel to Edge');
    const off = r.point.sub(from);
    expect(off.cross(d).length()).toBeLessThan(1e-6);
    expect(r.refEdge).toBeDefined();
  });

  it('infers a line perpendicular to it (in the drawing plane)', () => {
    const { at } = setup(oblique);
    at(p(10, 20 / 3), 1, 0);
    const r = at(from.addScaled(perp, 25), 0, 3, { from });
    expect(r.kind).toBe('perpendicular');
    expect(r.tooltip).toBe('Perpendicular to Edge');
    expect(r.point.sub(from).dot(d)).toBeCloseTo(0, 6);
    expect(r.point.z).toBeCloseTo(0, 6);
  });

  it('points and axes win over parallel', () => {
    // An endpoint lying on the parallel line wins.
    const { at } = setup((m) => {
      oblique(m);
      drawSegments(m, [[from.addScaled(d, 25), from.addScaled(d, 25).add(p(0, 0, 10))]]);
    });
    at(p(10, 20 / 3), 1, 0);
    expect(at(from.addScaled(d, 25), 2, 2, { from }).kind).toBe('endpoint');
    // A reference edge almost along red: the red axis wins where both are near.
    const near = setup((m) => drawSegments(m, [[p(0, 40), p(30, 40.6)]]));
    near.at(p(10, 40.2), 0, 1);
    const r = near.at(from.add(p(20, 0.2)), 0, 0, { from });
    expect(r.kind).toBe('axis');
    expect(r.axis).toBe('x');
  });

  it('ignores a parallel line hidden behind a face', () => {
    const { at } = setup((m) => {
      oblique(m);
      drawPolyline(m, [p(45, -60, 10), p(110, -60, 10), p(110, 40, 10), p(45, 40, 10)], true, { facing: Vec3.Z });
    });
    at(p(10, 20 / 3), 1, 0);
    const r = at(from.addScaled(d, 25), 0, 3, { from });
    expect(r.kind).toBe('on-face');
    expect(r.point.z).toBeCloseTo(10, 6);
  });

  it('↓ locks the parallel direction; ↓ again unlocks', () => {
    const { at } = setup(oblique);
    at(p(10, 20 / 3), 1, 0);
    const cur = at(from.addScaled(d, 25), 0, 3, { from });
    const locks = new InferenceLocks();
    locks.keyDown({ key: 'ArrowDown' } as KeyboardEvent, cur, from);
    const lock = locks.lock(from);
    expect(lock?.kind).toBe('line');
    // Far off the line, the point still lands on it.
    const r = at(p(20, -60), 0, 0, { from, lock });
    expect(r.kind).toBe('parallel');
    expect(r.point.sub(from).cross(d).length()).toBeLessThan(1e-6);
    locks.keyDown({ key: 'ArrowDown' } as KeyboardEvent, r, from);
    expect(locks.lock(from)).toBeNull();
  });
});

describe('InferenceEngine "From Point" tracking', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);
  const post = (m: Mesh) => drawSegments(m, [[p(40, 30), p(40, 50)]]);

  it('after hovering an endpoint, lines up with it along an axis', () => {
    const { at } = setup(post);
    expect(at(p(40, 30), 2, 2).kind).toBe('endpoint');
    const r = at(p(5, 30), 0, 3);
    expect(r.kind).toBe('from-point');
    expect(r.tooltip).toBe('From Point');
    expect(r.axis).toBe('x');
    expect(r.point.y).toBeCloseTo(30, 6);
    expect(r.point.z).toBeCloseTo(0, 6);
    expect(r.ref?.equals(p(40, 30))).toBe(true);
  });

  it('an axis from the start point stops where it lines up with the tracked point', () => {
    const { at } = setup(post);
    at(p(40, 30), 2, 2);
    const from = p(0, 0);
    const r = at(p(40, 0), 4, 2, { from });
    expect(r.kind).toBe('axis');
    expect(r.axis).toBe('x');
    expect(r.point.distanceTo(p(40, 0))).toBeLessThan(1e-9);
    expect(r.refTooltip).toBe('From Point');
  });

  it('works over a face for lines in its plane, and endpoints still win', () => {
    const { at } = setup((m) => {
      drawPolyline(m, [p(-20, -20), p(30, -20), p(30, 60), p(-20, 60)], true);
      drawSegments(m, [[p(60, 25), p(70, 25)]]);
    });
    at(p(60, 25), 2, 2);
    const r = at(p(0, 25), 0, 3);
    expect(r.kind).toBe('from-point');
    expect(r.point.y).toBeCloseTo(25, 6);
    expect(r.point.z).toBeCloseTo(0, 6);
    expect(at(p(30, 60), 2, 2).kind).toBe('endpoint');
  });

  it('does not track a point hidden behind a face', () => {
    const { at } = setup((m) => {
      drawSegments(m, [[p(40, 30), p(40, 50)]]);
      drawPolyline(m, [p(-30, 0, 10), p(60, 0, 10), p(60, 60, 10), p(-30, 60, 10)], true, { facing: Vec3.Z });
    }, 'top');
    // The endpoint is under the face: hovering it gives the face, so nothing is tracked.
    expect(at(p(40, 30), 2, 2).kind).toBe('on-face');
    expect(at(p(-50, 30), 0, 3).kind).not.toBe('from-point');
  });
});

describe('InferenceEngine tangent (cyan) from an arc end', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);
  const sixty = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 3);
  const drawArc = (m: Mesh, arc = sixty) => drawCurve(m, arcPoints(arc, 6), false, { kind: 'arc', center: arc.center, normal: arc.axis, radius: arc.radius });
  const t = p(-Math.sin(Math.PI / 3), Math.cos(Math.PI / 3));

  it('a line from the free end of an arc infers its tangent, forward only', () => {
    const { at } = setup((m) => drawArc(m));
    const from = sixty.end;
    const r = at(from.addScaled(t, 20), 0, 3, { from });
    expect(r.kind).toBe('tangent');
    expect(r.tooltip).toBe('Tangent to Arc');
    expect(r.point.sub(from).cross(t).length()).toBeLessThan(1e-6);
    expect(r.point.sub(from).dot(t)).toBeGreaterThan(0);
    // Backwards (into the arc's side) is not tangent.
    expect(at(from.addScaled(t, -20), 0, 3, { from }).kind).not.toBe('tangent');
  });

  it('↓ locks the tangent', () => {
    const { at } = setup((m) => drawArc(m));
    const from = sixty.end;
    const cur = at(from.addScaled(t, 20), 0, 3, { from });
    const locks = new InferenceLocks();
    locks.keyDown({ key: 'ArrowDown' } as KeyboardEvent, cur, from);
    const r = at(p(40, 40), 0, 0, { from, lock: locks.lock(from) });
    expect(r.kind).toBe('tangent');
    expect(r.point.sub(from).cross(t).length()).toBeLessThan(1e-6);
  });

  it('an axis that runs on tangent to the arc says so', () => {
    const quarter = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 2);
    const { at } = setup((m) => drawArc(m, quarter));
    const from = quarter.end; // (0, 10): the tangent is −red
    const r = at(p(-20, 10), 0, 3, { from });
    expect(r.kind).toBe('axis');
    expect(r.axis).toBe('x');
    expect(r.refTooltip).toBe('Tangent to Arc');
    const back = at(p(20, 10), 0, 3, { from });
    expect(back.axis).toBe('x');
    expect(back.refTooltip).toBeUndefined();
  });

  it('finds the tangent of an arc inside a group (world copies keep curve ids)', () => {
    const model = new Model();
    model.transact('Arc', (m) => drawArc(m));
    model.transact('Group', (m, mdl) => makeGroup(mdl, m, [], [...m.edges.values()], [], 'group'));
    const camera = new CameraController();
    camera.setSize(W, H);
    const engine = new InferenceEngine(() => ({ active: model.active, foreign: buildForeignGeometry(model) }), viewFromCamera(camera, () => ({ width: W, height: H })));
    const tan = engine.endTangent(sixty.end)!;
    expect(tan.curved).toBe(true);
    expect(tan.dir.distanceTo(t)).toBeLessThan(1e-9);
  });
});

describe('InferenceEngine tangent from imported curves', () => {
  it('a line from where an imported arc meets a straight edge infers the arc tangent', () => {
    const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);
    const sixty = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 3);
    const src = new Model();
    src.transact('Pie', (m) => {
      drawCurve(m, arcPoints(sixty, 6), false, { kind: 'arc', center: sixty.center, normal: sixty.axis, radius: 10 });
      drawSegments(m, [[p(0, 0), sixty.start], [sixty.end, p(0, 0)]]);
      const f = [...m.faces.values()][0]!;
      pushPull(m, f, f.normal.z < 0 ? -4 : 4);
    });
    const { at } = setup((m) => buildFromTriangles(m, modelTriangles(src)));
    const from = p(sixty.end.x, sixty.end.y, 4);
    const t = p(-Math.sin(Math.PI / 3), Math.cos(Math.PI / 3));
    const r = at(from.addScaled(t, 20), 0, 3, { from });
    expect(r.kind).toBe('tangent');
    expect(r.point.sub(from).cross(t).length()).toBeLessThan(1e-5);
  });
});
