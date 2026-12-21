import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CameraController, STANDARD_VIEWS, type Projection, type StandardView } from './CameraController';

const W = 1200;
const H = 800;

function make(projection: Projection = 'perspective'): CameraController {
  const c = new CameraController();
  c.setSize(W, H);
  c.setProjection(projection);
  return c;
}

function expectVec(actual: THREE.Vector3 | THREE.Vector2, expected: THREE.Vector3 | THREE.Vector2, digits = 6) {
  expect(actual.toArray().length).toBe(expected.toArray().length);
  actual.toArray().forEach((v, i) => expect(v).toBeCloseTo(expected.toArray()[i]!, digits));
}

const projections: Projection[] = ['perspective', 'parallel'];

describe('CameraController orbit', () => {
  it('keeps the pivot fixed on screen', () => {
    const c = make();
    const pivot = new THREE.Vector3(80, 20, 10);
    const before = c.projectToNdc(pivot);
    c.orbit(137, -64, pivot);
    expectVec(c.projectToNdc(pivot), before);
  });

  it('keeps the horizon level after many orbits', () => {
    const c = make();
    const pivot = new THREE.Vector3(10, -40, 5);
    for (let i = 0; i < 200; i++) c.orbit(Math.sin(i) * 40, Math.cos(i * 1.3) * 40, pivot);
    expect(c.right.z).toBeCloseTo(0, 9);
    expect(c.up.z).toBeGreaterThanOrEqual(0);
  });

  it('clamps at straight down instead of flipping over the top', () => {
    const c = make();
    c.orbit(0, 5000, c.target);
    expect(c.forward.z).toBeCloseTo(-1, 9);
    c.orbit(0, 500, c.target);
    expect(c.forward.z).toBeCloseTo(-1, 9);
    expect(c.up.z).toBeGreaterThanOrEqual(-1e-9);
    // Can still orbit back out of the top view.
    c.orbit(0, -200, c.target);
    expect(c.forward.z).toBeGreaterThan(-1);
  });

  it('dragging down raises the camera', () => {
    const c = make();
    const pivot = c.target;
    const before = c.position.z;
    c.orbit(0, 50, pivot);
    expect(c.position.z).toBeGreaterThan(before);
  });
});

describe.each(projections)('CameraController (%s)', (projection) => {
  it('pan keeps the grabbed point under the cursor', () => {
    const c = make(projection);
    const anchor = new THREE.Vector3(120, 60, 0);
    const before = c.projectToNdc(anchor);
    c.pan(40, -25, c.depthOf(anchor));
    const after = c.projectToNdc(anchor);
    expect(after.x - before.x).toBeCloseTo((2 * 40) / W, 6);
    expect(after.y - before.y).toBeCloseTo((2 * 25) / H, 6);
  });

  it('zoomAt keeps the zoom point fixed on screen', () => {
    const c = make(projection);
    const point = new THREE.Vector3(150, 90, 0);
    const before = c.projectToNdc(point);
    const distance = c.distance;
    c.zoomAt(point, 0.5);
    expectVec(c.projectToNdc(point), before);
    // Parallel: the view scale halves. Perspective: the focus moves to the zoom point.
    if (projection === 'parallel') expect(c.distance).toBeCloseTo(distance * 0.5, 9);
    else expect(c.distance).toBeCloseTo(c.depthOf(point), 9);
  });

  it('zoomAt never reaches the zoom point', () => {
    const c = make(projection);
    const point = c.target;
    for (let i = 0; i < 100; i++) c.zoomAt(point, 0.01);
    expect(c.distance).toBeGreaterThan(0);
    expect(c.position.distanceTo(point)).toBeGreaterThan(0);
  });

  it('zoomExtents fits the whole box on screen', () => {
    const c = make(projection);
    c.orbit(300, 120, c.target);
    const box = new THREE.Box3(new THREE.Vector3(-500, 200, 0), new THREE.Vector3(-100, 900, 300));
    c.zoomExtents(box.getBoundingSphere(new THREE.Sphere()), false);
    c.updateClipping(box.getBoundingSphere(new THREE.Sphere()));
    for (let i = 0; i < 8; i++) {
      const corner = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      const ndc = corner.clone().project(c.camera);
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(ndc.z)).toBeLessThanOrEqual(1); // inside near/far
    }
  });

  it('centerOn moves a point to the middle of the screen', () => {
    const c = make(projection);
    const point = new THREE.Vector3(200, 150, 40);
    c.centerOn(point, false);
    expectVec(c.projectToNdc(point), new THREE.Vector2(0, 0));
  });
});

describe('CameraController views and projection', () => {
  it('toggling projection keeps the focus plane the same size', () => {
    const c = make('perspective');
    // A point on the focus plane, offset sideways and up.
    const p = c.target.addScaledVector(c.right, 37).addScaledVector(c.up, -21);
    const persp = c.projectToNdc(p);
    c.toggleProjection();
    expect(c.projection).toBe('parallel');
    expectVec(c.projectToNdc(p), persp);
  });

  it.each(Object.keys(STANDARD_VIEWS) as StandardView[])('%s view has the expected orientation', (view) => {
    const c = make();
    const target = c.target;
    c.setStandardView(view, false);
    const { forward } = STANDARD_VIEWS[view];
    expectVec(c.forward, new THREE.Vector3(...forward).normalize());
    expectVec(c.target, target, 4);
    expect(c.right.z).toBeCloseTo(0, 9);
  });

  it('standard views put the red axis to the right where it is visible', () => {
    for (const view of ['top', 'bottom', 'front', 'back', 'iso'] as const) {
      const c = make();
      c.setStandardView(view, false);
      const xDir = new THREE.Vector3(1, 0, 0).dot(c.right);
      if (view === 'back') expect(xDir).toBeLessThan(0);
      else expect(xDir).toBeGreaterThan(0);
    }
  });

  it('updateClipping keeps the scene between near and far', () => {
    const c = make();
    const sphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 5000);
    c.updateClipping(sphere);
    expect(c.perspective.near).toBeGreaterThan(0);
    expect(c.perspective.near).toBeLessThan(c.distance);
    expect(c.perspective.far).toBeGreaterThan(c.position.distanceTo(sphere.center) + sphere.radius);
  });

  it('pointAtDepth returns a point at the requested depth on the ray', () => {
    for (const projection of projections) {
      const c = make(projection);
      c.updateClipping(new THREE.Sphere(new THREE.Vector3(), 500));
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(0.3, -0.4), c.camera);
      const p = c.pointAtDepth(ray.ray, 123);
      expect(c.depthOf(p)).toBeCloseTo(123, 6);
      expect(ray.ray.distanceToPoint(p)).toBeCloseTo(0, 6);
    }
  });
});

// ---- Navigation that keeps the model findable (docs/camera.md) ----------------

import { LIMIT_MIN_RADIUS, ORBIT_RAD_PER_PX, ZOOM_OUT_LIMIT } from './CameraController';
import { chooseGrabPoint, choosePivot, chooseZoomPoint, type CursorHit, type OrbitAround } from './pivot';
import { hitViewCube, viewCubeFaces } from './ViewCube';

const PART = new THREE.Box3(new THREE.Vector3(10, 20, 0), new THREE.Vector3(30, 40, 20));
const GRID = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(250, 250, 0));

function framedOn(box: THREE.Box3, projection: Projection = 'perspective'): CameraController {
  const c = make(projection);
  c.zoomExtents(box.getBoundingSphere(new THREE.Sphere()), false, 'iso');
  c.setModelBounds(box);
  c.updateClipping(box.clone().union(GRID).getBoundingSphere(new THREE.Sphere()));
  return c;
}

/** Elevation and heading of the view direction. */
function angles(c: CameraController) {
  const f = c.forward;
  return { elevation: Math.asin(f.z), heading: Math.atan2(f.y, f.x) };
}

describe('orbit feel', () => {
  it('turns by the same angle per pixel in any window size', () => {
    const turns = [[600, 400], [1200, 800], [2560, 1440]].map(([w, h]) => {
      const c = new CameraController();
      c.setSize(w!, h!);
      const before = angles(c).heading;
      c.orbit(100, 0, c.target);
      return angles(c).heading - before;
    });
    for (const t of turns) expect(Math.abs(t)).toBeCloseTo(100 * ORBIT_RAD_PER_PX, 9);
  });

  it('turns by the same angle near and far from the pivot', () => {
    for (const d of [5, 50_000]) {
      const c = make();
      c.lookAt(new THREE.Vector3(d, 0, d), new THREE.Vector3(0, 0, 0));
      const before = angles(c).elevation;
      c.orbit(0, 40, new THREE.Vector3(0, 0, 0));
      expect(before - angles(c).elevation).toBeCloseTo(40 * ORBIT_RAD_PER_PX, 9);
    }
  });
});

describe.each(projections)('limits that keep the model in view (%s)', (projection) => {
  it('zooming out eases to a stop at the zoom-out limit', () => {
    const c = framedOn(PART, projection);
    const limit = ZOOM_OUT_LIMIT * Math.max(PART.getBoundingSphere(new THREE.Sphere()).radius, LIMIT_MIN_RADIUS);
    const centre = PART.getCenter(new THREE.Vector3());
    const measure = () => (projection === 'parallel' ? c.distance : c.position.distanceTo(centre));
    const steps: number[] = [];
    for (let i = 0; i < 300; i++) {
      const before = measure();
      c.zoomAt(centre, Math.exp(100 * 0.002)); // one wheel notch out
      steps.push(measure() / before);
    }
    expect(measure()).toBeLessThanOrEqual(limit * (1 + 1e-9));
    expect(measure()).toBeGreaterThan(limit * 0.9);
    // Eased: the last notches move less than the first.
    expect(steps[steps.length - 1]!).toBeLessThan(steps[0]!);
    expect(c.lostReason()).toBeNull();
  });

  it('zooming out about a far point is limited too', () => {
    const c = framedOn(PART, projection);
    const far = new THREE.Vector3(3000, -2000, 0);
    for (let i = 0; i < 200; i++) c.zoomAt(far, 1.3);
    const limit = ZOOM_OUT_LIMIT * Math.max(PART.getBoundingSphere(new THREE.Sphere()).radius, LIMIT_MIN_RADIUS);
    const d = projection === 'parallel' ? c.distance : c.position.distanceTo(PART.getCenter(new THREE.Vector3()));
    expect(d).toBeLessThanOrEqual(limit * (1 + 1e-9));
  });

  it.each([
    [5000, 0],
    [-5000, 0],
    [0, 5000],
    [0, -5000],
    [3000, -4000],
  ])('panning by (%i, %i) px keeps part of the model on screen', (dx, dy) => {
    const c = framedOn(PART, projection);
    const depth = c.depthOf(PART.getCenter(new THREE.Vector3()));
    for (let i = 0; i < 50; i++) c.pan(dx / 50, dy / 50, depth);
    expect(c.offscreenBy(PART)).toBeLessThanOrEqual(1e-6);
    expect(c.lostReason()).toBeNull();
    // ...and panning back moves straight away (no stickiness at the limit).
    const before = c.position.clone();
    c.pan(-dx / 50, -dy / 50, depth);
    expect(c.position.distanceTo(before)).toBeGreaterThan(0);
  });

  it('pan has resistance before the hard stop', () => {
    const c = framedOn(PART, projection);
    const depth = c.depthOf(PART.getCenter(new THREE.Vector3()));
    const x = () => c.toScreen(PART.getCenter(new THREE.Vector3())).x;
    const moves: number[] = [];
    for (let i = 0; i < 80; i++) {
      const before = x();
      c.pan(20, 0, depth);
      moves.push(x() - before);
    }
    expect(moves[0]).toBeCloseTo(20, 6); // free while the model is well in view
    expect(moves.some((m) => m > 0.5 && m < 19)).toBe(true); // eased
    expect(moves[moves.length - 1]!).toBeLessThan(0.5); // stopped
    expect(c.offscreenBy(PART)).toBeLessThanOrEqual(1e-6);
  });
});

describe('lostReason', () => {
  it('is null when the model is framed', () => {
    for (const p of projections) expect(framedOn(PART, p).lostReason()).toBeNull();
  });

  it('is null with no model', () => {
    const c = make();
    expect(c.lostReason()).toBeNull();
  });

  it('spots a model off to the side, behind, far away, too small or clipped', () => {
    const c = framedOn(PART);
    const look = (from: THREE.Vector3Tuple, to: THREE.Vector3Tuple) => {
      c.lookAt(new THREE.Vector3(...from), new THREE.Vector3(...to));
      c.updateClipping(c.modelBounds!.clone().union(GRID).getBoundingSphere(new THREE.Sphere()));
    };
    look([500, -100, 10], [500, 500, 10]);
    expect(c.lostReason()).toBe('offscreen');
    // Partly level with the camera, but entirely off to the side.
    look([200, 30, 10], [200, 500, 10]);
    expect(c.lostReason()).toBe('offscreen');
    look([20, -100, 10], [20, -500, 10]);
    expect(c.lostReason()).toBe('behind');
    look([20, -30_000, 10], [20, 30, 10]);
    expect(c.lostReason()).toBe('far');

    const speck = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0.05, 0.05, 0.05));
    c.setModelBounds(speck);
    look([0, -300, 100], [0, 0, 0]);
    expect(c.lostReason()).toBe('tiny');

    c.setModelBounds(PART);
    look([20, -100, 10], [20, 30, 10]);
    c.perspective.far = 50; // as if the clipping planes were wrong
    expect(c.lostReason()).toBe('clipped');
  });
});

describe('standard views and Home', () => {
  it('a standard view turns around the given focus, keeping the zoom when the model stays in view', () => {
    const c = framedOn(PART);
    const sphere = PART.getBoundingSphere(new THREE.Sphere());
    c.zoomAt(sphere.center, 1.5);
    const distance = c.distance;
    c.setStandardView('top', false, sphere);
    expectVec(c.target, sphere.center, 6);
    expect(c.distance).toBeCloseTo(distance, 6);
    expect(c.lostReason()).toBeNull();
  });

  it('a standard view frames the focus if the model would be lost', () => {
    const c = framedOn(PART);
    // A far-off target, as after the old zoom toward the horizon.
    c.lookAt(new THREE.Vector3(3000, -3000, 2000), new THREE.Vector3(9000, 9000, 0));
    const sphere = PART.getBoundingSphere(new THREE.Sphere());
    c.setStandardView('front', false, sphere);
    expect(c.distance).toBeCloseTo(c.extentsDistance(sphere), 6);
    expect(c.lostReason()).toBeNull();
  });

  it('Home (zoomExtents in the iso view) shows the whole model from the iso direction', () => {
    const c = framedOn(PART);
    c.lookAt(new THREE.Vector3(3000, 0, 5), new THREE.Vector3(9000, 0, 0));
    c.zoomExtents(PART.getBoundingSphere(new THREE.Sphere()), false, 'iso');
    expectVec(c.forward, new THREE.Vector3(...STANDARD_VIEWS.iso.forward).normalize());
    expect(c.lostReason()).toBeNull();
  });
});

describe('clipping for small and large parts (STL imports from 5 mm to 5 m)', () => {
  it.each([5, 50, 500, 5000])('%i mm part: framed and zoomed onto a corner, nothing is clipped', (size) => {
    const box = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(size, size, size));
    const scene = box.clone().union(GRID).getBoundingSphere(new THREE.Sphere());
    const c = framedOn(box);
    c.updateClipping(scene);
    const corner = new THREE.Vector3(size, 0, size);
    const inView = (p: THREE.Vector3) => c.depthOf(p) > c.perspective.near && c.depthOf(p) < c.perspective.far;
    for (let i = 0; i < 8; i++) {
      const p = new THREE.Vector3(i & 1 ? size : 0, i & 2 ? size : 0, i & 4 ? size : 0);
      expect(inView(p)).toBe(true);
    }
    for (let i = 0; i < 40; i++) {
      c.zoomAt(corner, 0.8);
      c.updateClipping(scene);
      expect(inView(corner)).toBe(true);
    }
    expect(c.lostReason()).toBeNull();
  });
});

describe('view cube', () => {
  it('shows three faces in the iso view and maps clicks to standard views', () => {
    const c = make();
    c.setStandardView('iso', false);
    const faces = viewCubeFaces(c.quaternion, 50, 50, 20);
    expect(faces.map((f) => f.view).sort()).toEqual(['front', 'right', 'top']);
    for (const f of faces) expect(hitViewCube(faces, f.centre.x, f.centre.y)?.view).toBe(f.view);
    expect(hitViewCube(faces, 2, 2)).toBeNull();
  });

  it.each(['top', 'front', 'back', 'left', 'right', 'bottom'] as const)('looking from %s, that face fills the middle', (view) => {
    const c = make();
    c.setStandardView(view, false);
    const faces = viewCubeFaces(c.quaternion, 50, 50, 20);
    expect(hitViewCube(faces, 50, 50)?.view).toBe(view);
  });
});

// ---- Randomized stress test --------------------------------------------------

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

/** What a mouse at screen point (x, y) would hit: the part (a box), else the ground. */
function hitAt(c: CameraController, box: THREE.Box3, x: number, y: number): CursorHit | null {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2((x / W) * 2 - 1, 1 - (y / H) * 2), c.camera);
  const g = ray.ray.intersectBox(box, new THREE.Vector3());
  if (g) return { point: g, kind: 'geometry' };
  const ground = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), new THREE.Vector3());
  if (ground && (c.projection === 'parallel' || c.depthOf(ground) > 0) && Math.abs(c.depthOf(ground)) < c.distance * 50) return { point: ground, kind: 'ground' };
  return null;
}

describe.each([
  ['5 mm part', new THREE.Box3(new THREE.Vector3(100, 100, 0), new THREE.Vector3(105, 105, 5))],
  ['20 mm cube', PART],
  ['5 m part', new THREE.Box3(new THREE.Vector3(-2500, -2500, 0), new THREE.Vector3(2500, 2500, 5000))],
])('stress: random orbit/zoom/pan never loses the %s', (_name, box) => {
  it.each(['auto', 'cursor', 'model'] as OrbitAround[])('Orbit around: %s', (rule) => {
    for (const projection of projections) {
      // STRESS_SEED=n npx vitest run -t stress tries other sequences.
      const seed = rule.length * 7919 + (projection === 'parallel' ? 1 : 0) + Math.round(box.max.x) + Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.STRESS_SEED ?? 0);
      const rand = rng(seed);
      const c = framedOn(box, projection);
      const scene = box.clone().union(GRID).getBoundingSphere(new THREE.Sphere());
      const selection = rand() < 0.5 ? box.clone().expandByScalar(-0.25 * box.getSize(new THREE.Vector3()).x) : null;
      for (let step = 0; step < 400; step++) {
        const x = rand() * W;
        const y = rand() * H;
        const input = {
          rule,
          selection,
          hit: hitAt(c, box, x, y),
          model: box,
          onScreen: (p: THREE.Vector3) => c.isOnScreen(p),
          viewAxis: new THREE.Ray(c.position.clone(), c.forward),
          fallback: c.target,
        };
        const op = rand();
        const opName = op < 0.4 ? 'orbit' : op < 0.7 ? 'zoom' : 'pan';
        let used = '';
        if (op < 0.4) {
          // A drag of a few moves, fast ones included; the pivot is locked for the drag.
          const pv = choosePivot(input);
          const pivot = pv.point;
          used = `${pv.source} pivot ${pivot.toArray().map((v) => v.toFixed(2))}`;
          const n = 1 + Math.floor(rand() * 6);
          for (let i = 0; i < n; i++) c.orbit((rand() - 0.5) * 600, (rand() - 0.5) * 400, pivot);
        } else if (op < 0.7) {
          const zp = chooseZoomPoint(input);
          const point = zp.point;
          used = `${zp.source} zoom point ${point.toArray().map((v) => v.toFixed(2))}`;
          const notches = Math.round((rand() - 0.45) * 12);
          for (let i = 0; i < Math.abs(notches); i++) c.zoomAt(point, Math.exp(Math.sign(notches) * 100 * 0.002));
        } else {
          const depth = c.depthOf(chooseGrabPoint(input));
          for (let i = 0; i < 5; i++) c.pan((rand() - 0.5) * 900, (rand() - 0.5) * 900, depth);
        }
        c.updateClipping(scene);
        const reason = c.lostReason();
        if (reason !== null) {
          throw new Error(`seed ${seed} step ${step} (${projection}): model lost (${reason}) after ${opName} ${used}; near ${c.perspective.near}, focus ${c.distance}`);
        }
        // The model's centre stays within reach (never beyond the far threshold), and
        // its bounding box keeps showing on screen.
        const centre = box.getCenter(new THREE.Vector3());
        const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
        const d = projection === 'parallel' ? c.distance : c.position.distanceTo(centre);
        // (Orbiting around an off-centre pivot or panning can add a little; "far" is 1.5x.)
        expect(d).toBeLessThanOrEqual(ZOOM_OUT_LIMIT * 1.5 * Math.max(radius, LIMIT_MIN_RADIUS));
        expect(c.offscreenBy(box, 1)).toBeLessThanOrEqual(1e-6);
      }
      expect(c.right.z).toBeCloseTo(0, 9); // horizon still level
    }
  });
});
