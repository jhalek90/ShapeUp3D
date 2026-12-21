import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CameraController } from './CameraController';
import { chooseGrabPoint, choosePivot, chooseZoomPoint, closestPointToRay, type CursorHit, type OrbitAround, type PivotInput } from './pivot';

const W = 1200;
const H = 800;
/** The 20 mm cube from the bug report, sitting on the ground. */
const CUBE = new THREE.Box3(new THREE.Vector3(10, 20, 0), new THREE.Vector3(30, 40, 20));
const CENTRE = CUBE.getCenter(new THREE.Vector3());

function framed(): CameraController {
  const c = new CameraController();
  c.setSize(W, H);
  c.zoomExtents(CUBE.getBoundingSphere(new THREE.Sphere()), false, 'iso');
  c.setModelBounds(CUBE);
  return c;
}

function input(c: CameraController, rule: OrbitAround, extra: Partial<PivotInput> = {}): PivotInput {
  return {
    rule,
    model: CUBE,
    onScreen: (p) => c.isOnScreen(p),
    viewAxis: new THREE.Ray(c.position.clone(), c.forward),
    fallback: c.target,
    ...extra,
  };
}

const geometry = (x: number, y: number, z: number): CursorHit => ({ point: new THREE.Vector3(x, y, z), kind: 'geometry' });
const ground = (x: number, y: number): CursorHit => ({ point: new THREE.Vector3(x, y, 0), kind: 'ground' });

describe('choosePivot rules', () => {
  const selection = new THREE.Box3(new THREE.Vector3(10, 20, 20), new THREE.Vector3(30, 40, 20)); // the top face

  it('Auto: selection centre first', () => {
    const c = framed();
    const p = choosePivot(input(c, 'auto', { selection, hit: geometry(30, 25, 5) }));
    expect(p.source).toBe('selection');
    expect(p.point.toArray()).toEqual([20, 30, 20]);
  });

  it('Auto: geometry under the cursor when nothing is selected', () => {
    const c = framed();
    const p = choosePivot(input(c, 'auto', { hit: geometry(30, 25, 5) }));
    expect(p).toEqual({ point: new THREE.Vector3(30, 25, 5), source: 'cursor' });
  });

  it('Auto: model centre over empty space (never the empty point)', () => {
    const c = framed();
    const p = choosePivot(input(c, 'auto', { hit: null }));
    expect(p.source).toBe('model');
    expect(p.point.distanceTo(CENTRE)).toBeLessThan(1e-9);
  });

  it('far ground is ignored; ground next to the part moves onto its box', () => {
    const c = framed();
    const far = choosePivot(input(c, 'auto', { hit: ground(700, 30) }));
    expect(far.source).toBe('model');
    const near = choosePivot(input(c, 'auto', { hit: ground(35, 30) }));
    expect(near.source).toBe('cursor');
    expect(near.point.toArray()).toEqual([30, 30, 0]);
    expect(CUBE.containsPoint(near.point)).toBe(true);
  });

  it('Auto skips a selection whose centre is off screen', () => {
    const c = framed();
    const offscreen = new THREE.Box3(new THREE.Vector3(5000, 0, 0), new THREE.Vector3(5010, 10, 10));
    expect(choosePivot(input(c, 'auto', { selection: offscreen, hit: geometry(30, 25, 5) })).source).toBe('cursor');
    // ...but the explicit Selection rule uses it anyway.
    expect(choosePivot(input(c, 'selection', { selection: offscreen })).source).toBe('selection');
  });

  it('Selection rule without a selection falls back to the model centre, not the cursor', () => {
    const c = framed();
    expect(choosePivot(input(c, 'selection', { hit: geometry(30, 25, 5) })).source).toBe('model');
  });

  it('Cursor rule ignores the selection', () => {
    const c = framed();
    expect(choosePivot(input(c, 'cursor', { selection, hit: geometry(30, 25, 5) })).source).toBe('cursor');
  });

  it('Model rule always uses the model centre', () => {
    const c = framed();
    const p = choosePivot(input(c, 'model', { selection, hit: geometry(30, 25, 5) }));
    expect(p.source).toBe('model');
    expect(p.point.distanceTo(CENTRE)).toBeLessThan(1e-9);
  });

  it('a pivot set by hand beats every rule', () => {
    const c = framed();
    const custom = new THREE.Vector3(11, 21, 1);
    for (const rule of ['auto', 'selection', 'cursor', 'model'] as const) {
      const p = choosePivot(input(c, rule, { custom, selection, hit: geometry(30, 25, 5) }));
      expect(p).toEqual({ point: custom, source: 'set' });
    }
  });

  it('model centre off screen: the nearest point of the model on the line of sight', () => {
    const c = framed();
    const big = new THREE.Box3(new THREE.Vector3(-2000, -2000, 0), new THREE.Vector3(2000, 2000, 100));
    // Look at a corner of a big plate, so its centre is off screen.
    c.lookAt(new THREE.Vector3(1900, 1700, 300), new THREE.Vector3(1900, 1900, 50));
    c.setModelBounds(big);
    const p = choosePivot(input(c, 'model', { model: big }));
    expect(p.source).toBe('model');
    expect(big.containsPoint(p.point)).toBe(true);
    expect(c.isOnScreen(p.point)).toBe(true);
  });

  it('empty model: the cursor ground point, else the camera target', () => {
    const c = framed();
    expect(choosePivot(input(c, 'auto', { model: null, hit: ground(700, 30) })).point.x).toBe(700);
    const p = choosePivot(input(c, 'auto', { model: null, hit: null }));
    expect(p.source).toBe('view');
    expect(p.point.distanceTo(c.target)).toBeLessThan(1e-9);
  });
});

describe('zoom and pan points', () => {
  it('zoom goes to the geometry under the cursor, else to the pivot rule point', () => {
    const c = framed();
    expect(chooseZoomPoint(input(c, 'auto', { hit: geometry(30, 25, 5) })).point.toArray()).toEqual([30, 25, 5]);
    // Over far ground (where the old zoom raced toward the horizon): the model centre.
    expect(chooseZoomPoint(input(c, 'auto', { hit: ground(900, 30) })).point.distanceTo(CENTRE)).toBeLessThan(1e-9);
  });

  it('pan grabs ground near the model as is, but never a far ground point', () => {
    const c = framed();
    expect(chooseGrabPoint(input(c, 'auto', { hit: ground(35, 30) })).toArray()).toEqual([35, 30, 0]);
    expect(chooseGrabPoint(input(c, 'auto', { hit: ground(900, 30) })).distanceTo(CENTRE)).toBeLessThan(1e-9);
  });
});

describe('closestPointToRay', () => {
  it('finds the point of a box on the ray when the ray goes through it', () => {
    const box = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 10, 10));
    const ray = new THREE.Ray(new THREE.Vector3(5, 5, 100), new THREE.Vector3(0, 0, -1));
    const p = closestPointToRay(box, ray);
    expect(box.containsPoint(p)).toBe(true);
    expect(ray.distanceToPoint(p)).toBeLessThan(1e-6);
  });

  it('finds the nearest corner when the ray misses', () => {
    const box = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(10, 10, 10));
    const ray = new THREE.Ray(new THREE.Vector3(20, 20, 100), new THREE.Vector3(0, 0, -1));
    const p = closestPointToRay(box, ray);
    expect([p.x, p.y]).toEqual([10, 10]);
    expect(ray.distanceToPoint(p)).toBeCloseTo(Math.SQRT2 * 10, 9);
  });
});
