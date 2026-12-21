import * as THREE from 'three';
import { clipSegmentInFront } from './clip';

// SketchUp-style camera. Holds one pose (position + orientation + focus distance)
// and drives both a perspective and a parallel (orthographic) camera from it.
//
// Conventions: Z is up and the horizon is always kept level (the camera never
// rolls). `distance` is the focus distance: the target point sits that far in
// front of the camera, and in parallel projection it sets the zoom level, so
// toggling projection keeps things at the target depth the same size.
//
// This class has no DOM dependencies so it can be unit-tested in Node.

export type Projection = 'perspective' | 'parallel';
export type StandardView = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';

export const STANDARD_VIEWS: Record<StandardView, { forward: THREE.Vector3Tuple; up: THREE.Vector3Tuple }> = {
  iso: { forward: [-1, 1, -1], up: [0, 0, 1] },
  top: { forward: [0, 0, -1], up: [0, 1, 0] },
  bottom: { forward: [0, 0, 1], up: [0, -1, 0] },
  front: { forward: [0, 1, 0], up: [0, 0, 1] },
  back: { forward: [0, -1, 0], up: [0, 0, 1] },
  left: { forward: [1, 0, 0], up: [0, 0, 1] },
  right: { forward: [-1, 0, 0], up: [0, 0, 1] },
};

/**
 * Orbit speed in radians per pixel of mouse travel. Fixed (not per viewport height)
 * so the same hand movement turns the view by the same angle in any window size.
 * ~0.29 deg/px: a 630 px drag turns half way round.
 */
export const ORBIT_RAD_PER_PX = 0.005;
const MIN_DISTANCE = 1e-3;
const TRANSITION_MS = 300;
/** Extra room left around the model by Zoom Extents. */
const EXTENTS_MARGIN = 1.08;

// ---- "Never lose the model" limits (see docs/camera.md) ----
/** Zooming out stops this many model radii from the model's centre. */
export const ZOOM_OUT_LIMIT = 40;
/** Radius floor for the zoom-out limit, so a 5 mm part still lets you see the build plate. */
export const LIMIT_MIN_RADIUS = 10;
/** Zoom-out slows down over this last fraction of the allowed range. */
const ZOOM_EASE_ZONE = 0.4;
/** Pan keeps at least this many pixels of the model's bounding box on screen. */
export const PAN_KEEP_PX = 48;
/** Pan meets growing resistance over this many pixels before the limit. */
const PAN_EASE_PX = 160;
/** A model smaller than this on screen (bounding-sphere diameter, px) counts as lost. */
export const TINY_PX = 6;

/** Why the model can't be seen, if it can't (drives the "find your model" hint). */
export type LostReason = 'offscreen' | 'behind' | 'far' | 'tiny' | 'clipped';

interface Pose {
  target: THREE.Vector3;
  distance: number;
  quaternion: THREE.Quaternion;
}

export class CameraController {
  readonly perspective = new THREE.PerspectiveCamera(35, 1, 1, 1000);
  readonly parallel = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  readonly position = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();

  private _distance = 1;
  private _projection: Projection = 'perspective';
  private width = 1;
  private height = 1;
  private transition: { from: Pose; to: Pose; start: number } | null = null;
  /** Bounding box of all visible geometry; null for an empty model (then nothing is limited). */
  private bounds: THREE.Box3 | null = null;

  constructor() {
    this.perspective.up.set(0, 0, 1);
    this.parallel.up.set(0, 0, 1);
    this.lookAt(new THREE.Vector3(250, -350, 220), new THREE.Vector3(50, 50, 0));
  }

  // ---- State ---------------------------------------------------------------

  get camera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this._projection === 'perspective' ? this.perspective : this.parallel;
  }

  get projection(): Projection {
    return this._projection;
  }

  get distance(): number {
    return this._distance;
  }

  /** Vertical field of view in degrees (also sets the parallel projection scale). */
  get fov(): number {
    return this.perspective.fov;
  }

  get forward(): THREE.Vector3 {
    return new THREE.Vector3(0, 0, -1).applyQuaternion(this.quaternion);
  }

  get right(): THREE.Vector3 {
    return new THREE.Vector3(1, 0, 0).applyQuaternion(this.quaternion);
  }

  get up(): THREE.Vector3 {
    return new THREE.Vector3(0, 1, 0).applyQuaternion(this.quaternion);
  }

  get target(): THREE.Vector3 {
    return this.position.clone().addScaledVector(this.forward, this._distance);
  }

  get isAnimating(): boolean {
    return this.transition !== null;
  }

  /** Viewport size in CSS pixels. */
  get viewSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** The model bounds the pan/zoom limits and the lost-model checks work with. */
  get modelBounds(): THREE.Box3 | null {
    return this.bounds;
  }

  setModelBounds(box: THREE.Box3 | null): void {
    this.bounds = box && !box.isEmpty() ? box.clone() : null;
  }

  setSize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.apply();
  }

  setProjection(projection: Projection): void {
    this._projection = projection;
    this.apply();
  }

  toggleProjection(): void {
    this.setProjection(this._projection === 'perspective' ? 'parallel' : 'perspective');
  }

  setFov(degrees: number): void {
    this.perspective.fov = THREE.MathUtils.clamp(degrees, 1, 120);
    this.apply();
  }

  lookAt(position: THREE.Vector3, target: THREE.Vector3): void {
    this.transition = null;
    const forward = target.clone().sub(position);
    this.position.copy(position);
    this._distance = Math.max(forward.length(), MIN_DISTANCE);
    this.quaternion.copy(orientation(forward, new THREE.Vector3(0, 0, 1)));
    this.apply();
  }

  // ---- Navigation ----------------------------------------------------------

  /** Orbits around `pivot` by a mouse movement in pixels ("grab the model" direction). */
  orbit(dxPx: number, dyPx: number, pivot: THREE.Vector3): void {
    this.transition = null;
    this.guarded((s) => this.orbitBy(dxPx * s, dyPx * s, pivot));
  }

  /** Pans by a mouse movement in pixels, so a point at `depth` stays under the cursor. */
  pan(dxPx: number, dyPx: number, depth = this._distance): void {
    this.transition = null;
    const w = this.worldPerPixel(depth);
    const move = this.right.multiplyScalar(-dxPx * w).addScaledVector(this.up, dyPx * w);
    // Pans ease in to the limit (resistance), so they don't stop dead.
    this.guarded((s) => {
      this.position.addScaledVector(move, s);
      this.apply();
    }, PAN_EASE_PX);
  }

  /**
   * Zooms by scaling the whole view about `point` (factor < 1 zooms in).
   * The point keeps its screen position in both projections. In perspective the focus
   * distance then becomes the point's depth: it used to be scaled blindly and could drift
   * to metres while the part was millimetres away, which pushed the near plane past it.
   */
  zoomAt(point: THREE.Vector3, factor: number): void {
    this.transition = null;
    if (!(factor > 0)) return;
    // Don't let the camera reach the zoom point or the focus distance collapse.
    const toPoint = this.position.distanceTo(point);
    const minFactor = Math.max(MIN_DISTANCE / this._distance, toPoint > 0 ? MIN_DISTANCE / toPoint : 0);
    factor = Math.max(factor, minFactor);
    if (factor > 1 && this.bounds) factor = this.limitZoomOut(point, factor, this.bounds);
    const f = factor;
    this.guarded((s) => {
      const k = Math.pow(f, s);
      this.position.sub(point).multiplyScalar(k).add(point);
      const depth = this.depthOf(point);
      this._distance = this._projection === 'perspective' && depth > MIN_DISTANCE ? depth : this._distance * k;
      this.apply();
    });
  }

  private orbitBy(dxPx: number, dyPx: number, pivot: THREE.Vector3): void {
    const yaw = -dxPx * ORBIT_RAD_PER_PX;

    // Dragging down lifts the camera, i.e. lowers the view elevation; clamp at straight up/down.
    const elevation = Math.asin(THREE.MathUtils.clamp(this.forward.z, -1, 1));
    const newElevation = THREE.MathUtils.clamp(elevation - dyPx * ORBIT_RAD_PER_PX, -Math.PI / 2, Math.PI / 2);
    const pitch = newElevation - elevation;

    const rotation = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 0, 1), yaw)
      .multiply(new THREE.Quaternion().setFromAxisAngle(this.right, pitch));

    this.position.sub(pivot).applyQuaternion(rotation).add(pivot);
    this.quaternion.premultiply(rotation);
    this.level();
    this.apply();
  }

  /**
   * Runs a view change `step(1)`, then makes sure it didn't hide the model: a change
   * that leaves less of the model's bounding box on screen than PAN_KEEP_PX (and less
   * than before) is cut back to the largest fraction `step(s)` that doesn't. Changes
   * that bring the model back are never held up. With `easeZone` the change also slows
   * down over the last that-many pixels before the limit (pan resistance).
   *
   * Orbit and zoom pivot on a point of the model that's on screen, which already keeps
   * it in view; this is the backstop for the cases where no such point exists.
   */
  private guarded(step: (s: number) => void, easeZone = 0): void {
    const box = this.bounds;
    if (!box) {
      step(1);
      return;
    }
    const start = { position: this.position.clone(), quaternion: this.quaternion.clone(), distance: this._distance };
    const reset = () => {
      this.position.copy(start.position);
      this.quaternion.copy(start.quaternion);
      this._distance = start.distance;
    };
    const before = this.offscreenBy(box);
    step(1);
    const after = this.offscreenBy(box);
    if (after <= before || after <= -easeZone) return;
    const allowed = Math.max(before, 0);
    const ok = (s: number) => {
      reset();
      step(s);
      return this.offscreenBy(box) <= allowed;
    };
    let lo = 0;
    let hi = easeZone > 0 ? THREE.MathUtils.clamp(-before / easeZone, 0, 1) : 1;
    if (hi > 0 && ok(hi)) lo = hi;
    else for (let i = 0; i < 20 && hi > 0; i++) ok((lo + hi) / 2) ? (lo = (lo + hi) / 2) : (hi = (lo + hi) / 2);
    reset();
    if (lo > 0) step(lo);
    else this.apply();
  }

  /** Pans so `point` is in the centre of the view (and, in perspective, becomes the focus). */
  centerOn(point: THREE.Vector3, animate = true): void {
    const forward = this.forward;
    const depth = point.clone().sub(this.position).dot(forward);
    if (this._projection === 'perspective' && depth <= MIN_DISTANCE) return;
    const distance = this._projection === 'perspective' ? depth : this._distance;
    this.animateTo({ target: point.clone(), distance, quaternion: this.quaternion.clone() }, animate);
  }

  /** Fits a bounding sphere in view, keeping the current direction (or looking from `view`). */
  zoomExtents(sphere: THREE.Sphere, animate = true, view?: StandardView): void {
    const quaternion = view ? standardOrientation(view) : this.quaternion.clone();
    this.animateTo({ target: sphere.center.clone(), distance: this.extentsDistance(sphere), quaternion }, animate);
  }

  /** Focus distance at which `sphere` just fits the view. */
  extentsDistance(sphere: THREE.Sphere): number {
    const r = Math.max(sphere.radius, 1);
    const halfV = THREE.MathUtils.degToRad(this.fov) / 2;
    const aspect = this.width / this.height;
    let distance: number;
    if (this._projection === 'perspective') {
      const halfH = Math.atan(Math.tan(halfV) * aspect);
      distance = (r * EXTENTS_MARGIN) / Math.sin(Math.min(halfV, halfH));
    } else {
      distance = (r * EXTENTS_MARGIN * Math.max(1, 1 / aspect)) / Math.tan(halfV);
    }
    return distance;
  }

  /**
   * Looks along a standard direction. Without `focus` it keeps the current target and
   * distance (the old SketchUp behaviour). With `focus` (the selection's or model's
   * bounds) it turns around that instead and keeps the current zoom, unless the model
   * would then be lost (too far, off screen), in which case it frames `focus`.
   */
  setStandardView(view: StandardView, animate = true, focus?: THREE.Sphere): void {
    const quaternion = standardOrientation(view);
    if (!focus) {
      this.animateTo({ target: this.target, distance: this._distance, quaternion }, animate);
      return;
    }
    const fit = this.extentsDistance(focus);
    let pose: Pose = { target: focus.center.clone(), distance: Math.max(this._distance, fit * 0.05), quaternion };
    if (this.withPose(pose, () => this.lostReason() !== null)) pose = { ...pose, distance: fit };
    this.animateTo(pose, animate);
  }

  // ---- Lost-model checks ---------------------------------------------------

  /**
   * Why the model can't be seen from here, or null if (part of) it is in view. Only
   * looks at the bounding box: cheap enough to run every frame.
   */
  lostReason(): LostReason | null {
    const box = this.bounds;
    if (!box) return null;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const corners = boxCorners(box);
    const depths = corners.map((p) => this.depthOf(p));
    const minDepth = Math.min(...depths);
    const maxDepth = Math.max(...depths);
    if (this._projection === 'perspective') {
      if (maxDepth <= 0) return 'behind';
      if (maxDepth < this.perspective.near || minDepth > this.perspective.far) return 'clipped';
    }
    if (this.modelDistance() > ZOOM_OUT_LIMIT * 1.5 * Math.max(sphere.radius, LIMIT_MIN_RADIUS)) return 'far';
    const depth = this._projection === 'perspective' ? Math.max(this.depthOf(sphere.center), minDepth, 1e-9) : this._distance;
    if ((2 * sphere.radius) / this.worldPerPixel(depth) < TINY_PX) return 'tiny';
    if (this.offscreenBy(box, 1) > 0) return 'offscreen';
    return null;
  }

  /**
   * How many pixels short the box is of showing `keep` px (or all of itself, if it's
   * smaller) on screen along x or y; negative = that much spare.
   */
  offscreenBy(box: THREE.Box3, keep = PAN_KEEP_PX): number {
    const rect = this.screenRect(box);
    if (!rect) return Infinity;
    const overlapX = Math.min(rect.maxX, this.width) - Math.max(rect.minX, 0);
    const overlapY = Math.min(rect.maxY, this.height) - Math.max(rect.minY, 0);
    const needX = Math.min(keep, rect.maxX - rect.minX);
    const needY = Math.min(keep, rect.maxY - rect.minY);
    return Math.max(needX - overlapX, needY - overlapY);
  }

  /**
   * Screen rectangle (CSS px, y down) of the part of a box in front of the camera, or
   * null if it's all behind. In perspective the box's edges are clipped at a small
   * depth first: projecting points behind the camera gives nonsense.
   */
  screenRect(box: THREE.Box3): { minX: number; minY: number; maxX: number; maxY: number } | null {
    const corners = boxCorners(box);
    let points = corners;
    if (this._projection === 'perspective') {
      // A fixed clip depth (not the near plane, which changes every frame) so the
      // limits and the lost-model check agree from one frame to the next.
      const minDepth = Math.max(1e-6, 1e-4 * box.min.distanceTo(box.max));
      const forward = this.forward;
      points = [];
      for (const [i, j] of BOX_EDGES) {
        const seg = clipSegmentInFront(corners[i]!, corners[j]!, this.position, forward, minDepth);
        if (seg) points.push(...seg);
      }
      if (points.length === 0) return null;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      const s = this.toScreen(p);
      minX = Math.min(minX, s.x);
      maxX = Math.max(maxX, s.x);
      minY = Math.min(minY, s.y);
      maxY = Math.max(maxY, s.y);
    }
    return { minX, minY, maxX, maxY };
  }

  /** Screen position (CSS px, y down) of a world point in front of the camera. */
  toScreen(p: THREE.Vector3): THREE.Vector2 {
    const n = this.projectToNdc(p);
    return new THREE.Vector2(((n.x + 1) / 2) * this.width, ((1 - n.y) / 2) * this.height);
  }

  /** True if a world point is in front of the camera and inside the view. */
  isOnScreen(p: THREE.Vector3, marginPx = 0): boolean {
    if (this._projection === 'perspective' && this.depthOf(p) <= this.perspective.near) return false;
    const s = this.toScreen(p);
    return s.x >= -marginPx && s.y >= -marginPx && s.x <= this.width + marginPx && s.y <= this.height + marginPx;
  }

  /** How far "out" the view is from the model: camera distance in perspective, view scale in parallel. */
  private modelDistance(): number {
    if (!this.bounds) return 0;
    if (this._projection === 'parallel') return this._distance;
    return this.position.distanceTo(this.bounds.getCenter(new THREE.Vector3()));
  }

  /** Reduces a zoom-out factor so the view eases to a stop at the zoom-out limit. */
  private limitZoomOut(point: THREE.Vector3, factor: number, box: THREE.Box3): number {
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const max = ZOOM_OUT_LIMIT * Math.max(sphere.radius, LIMIT_MIN_RADIUS);
    const now = this.modelDistance();
    if (now >= max) return 1;
    const ease = THREE.MathUtils.clamp((max - now) / (max * ZOOM_EASE_ZONE), 0, 1);
    factor = Math.pow(factor, ease);
    if (this._projection === 'parallel') return Math.min(factor, max / this._distance);
    // Distance from the model centre after scaling the camera about `point` by f:
    // |b + f a| with a = position - point, b = point - centre. Solve |b + f a| = max.
    const a = this.position.clone().sub(point);
    const b = point.clone().sub(sphere.center);
    const at = (f: number) => b.clone().addScaledVector(a, f).length();
    if (at(factor) <= max) return factor;
    const A = a.lengthSq();
    const B = 2 * a.dot(b);
    const C = b.lengthSq() - max * max;
    const disc = B * B - 4 * A * C;
    if (A < 1e-18 || disc < 0) return 1;
    return Math.max(1, (-B + Math.sqrt(disc)) / (2 * A));
  }

  /** Runs `fn` with the camera temporarily in `pose`. */
  private withPose<T>(pose: Pose, fn: () => T): T {
    const saved = { position: this.position.clone(), quaternion: this.quaternion.clone(), distance: this._distance };
    this.setPose(pose);
    try {
      return fn();
    } finally {
      this.position.copy(saved.position);
      this.quaternion.copy(saved.quaternion);
      this._distance = saved.distance;
      this.apply();
    }
  }

  // ---- Per-frame -----------------------------------------------------------

  /** Advances any running transition. Returns true if the view changed. */
  update(now: number): boolean {
    const tr = this.transition;
    if (!tr) return false;
    const t = Math.min(1, (now - tr.start) / TRANSITION_MS);
    const e = t * t * (3 - 2 * t); // smoothstep
    this.setPose({
      target: tr.from.target.clone().lerp(tr.to.target, e),
      // Interpolate distance geometrically so big zoom changes feel even.
      distance: tr.from.distance * Math.pow(tr.to.distance / tr.from.distance, e),
      quaternion: tr.from.quaternion.clone().slerp(tr.to.quaternion, e),
    });
    if (t >= 1) this.transition = null;
    return true;
  }

  /** Sets near/far planes so `sphere` (everything drawn) is inside the view volume. */
  updateClipping(sphere: THREE.Sphere): void {
    const d = this.position.distanceTo(sphere.center);
    const r = sphere.radius;
    const extent = Math.max(d + r, this._distance) * 4;

    // Perspective: keep near as far out as possible for depth precision,
    // but never beyond the focus point or the nearest scene geometry.
    let near = Math.max((d - r) * 0.5, extent * 1e-5);
    near = Math.min(near, this._distance * 0.5);
    // Never past the model: the nearest geometry is at least as far as its bounding box.
    const toModel = this.bounds ? this.bounds.distanceToPoint(this.position) : 0;
    if (toModel > 0) near = Math.min(near, toModel * 0.5);
    near = Math.max(near, 1e-4);
    this.perspective.near = near;
    this.perspective.far = extent;
    this.perspective.updateProjectionMatrix();

    // Parallel: depth is linear, so a symmetric range around the camera is fine and
    // nothing gets clipped when zooming "into" the model.
    this.parallel.near = -extent;
    this.parallel.far = extent;
    this.parallel.updateProjectionMatrix();
  }

  // ---- Helpers -------------------------------------------------------------

  /** World units per screen pixel at the given depth in front of the camera. */
  worldPerPixel(depth = this._distance): number {
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(this.fov) / 2);
    const d = this._projection === 'perspective' ? depth : this._distance;
    return (2 * d * tanHalf) / this.height;
  }

  /** Depth of a point along the view direction. */
  depthOf(point: THREE.Vector3): number {
    return point.clone().sub(this.position).dot(this.forward);
  }

  /** The point on `ray` at the given depth in front of the camera. */
  pointAtDepth(ray: THREE.Ray, depth: number): THREE.Vector3 {
    const forward = this.forward;
    const along = ray.direction.dot(forward);
    const originDepth = ray.origin.clone().sub(this.position).dot(forward);
    const t = Math.abs(along) < 1e-12 ? 0 : (depth - originDepth) / along;
    return ray.at(t, new THREE.Vector3());
  }

  /** Normalized device coordinates (-1..1) of a world point. */
  projectToNdc(point: THREE.Vector3): THREE.Vector2 {
    const p = point.clone().project(this.camera);
    return new THREE.Vector2(p.x, p.y);
  }

  private animateTo(pose: Pose, animate: boolean): void {
    if (!animate) {
      this.transition = null;
      this.setPose(pose);
      return;
    }
    this.transition = {
      from: { target: this.target, distance: this._distance, quaternion: this.quaternion.clone() },
      to: pose,
      start: performance.now(),
    };
  }

  private setPose(pose: Pose): void {
    this.quaternion.copy(pose.quaternion);
    this._distance = Math.max(pose.distance, MIN_DISTANCE);
    this.position.copy(pose.target).addScaledVector(this.forward, -this._distance);
    this.apply();
  }

  /** Removes accumulated roll so the camera's right vector stays horizontal. */
  private level(): void {
    const right = this.right.setZ(0);
    if (right.lengthSq() < 1e-12) return;
    right.normalize();
    const forward = this.forward;
    forward.addScaledVector(right, -forward.dot(right)).normalize();
    const up = right.clone().cross(forward);
    const m = new THREE.Matrix4().makeBasis(right, up, forward.negate());
    this.quaternion.setFromRotationMatrix(m);
  }

  /** Pushes the pose into both three.js cameras. */
  private apply(): void {
    const aspect = this.width / this.height;
    for (const cam of [this.perspective, this.parallel]) {
      cam.position.copy(this.position);
      cam.quaternion.copy(this.quaternion);
    }
    this.perspective.aspect = aspect;
    this.perspective.updateProjectionMatrix();

    const halfH = this._distance * Math.tan(THREE.MathUtils.degToRad(this.fov) / 2);
    this.parallel.top = halfH;
    this.parallel.bottom = -halfH;
    this.parallel.left = -halfH * aspect;
    this.parallel.right = halfH * aspect;
    this.parallel.updateProjectionMatrix();

    this.perspective.updateMatrixWorld(true);
    this.parallel.updateMatrixWorld(true);
  }
}

function standardOrientation(view: StandardView): THREE.Quaternion {
  const { forward, up } = STANDARD_VIEWS[view];
  return orientation(new THREE.Vector3(...forward), new THREE.Vector3(...up));
}

/** Corner index pairs of a box's 12 edges (corner i has bit 1 = x, 2 = y, 4 = z at max). */
const BOX_EDGES: [number, number][] = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

function boxCorners(box: THREE.Box3): THREE.Vector3[] {
  const { min, max } = box;
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < 8; i++) out.push(new THREE.Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z));
  return out;
}

/** Camera orientation looking along `forward` with `up` as the screen-up hint. */
function orientation(forward: THREE.Vector3, up: THREE.Vector3): THREE.Quaternion {
  const f = forward.clone().normalize();
  let r = f.clone().cross(up);
  if (r.lengthSq() < 1e-12) r = f.clone().cross(new THREE.Vector3(0, 1, 0)); // looking straight along `up`
  r.normalize();
  const u = r.clone().cross(f);
  const m = new THREE.Matrix4().makeBasis(r, u, f.negate());
  return new THREE.Quaternion().setFromRotationMatrix(m);
}
