import * as THREE from 'three';

// Which point the camera orbits, zooms and pans around. Pure maths (no DOM), so
// every rule is unit-tested; Navigator.ts feeds it the live picks. See docs/camera.md.

/** The "Orbit around" setting. Auto = selection, else geometry under the cursor, else model centre. */
export type OrbitAround = 'auto' | 'selection' | 'cursor' | 'model';

export const ORBIT_AROUND_LABELS: Record<OrbitAround, string> = {
  auto: 'Auto',
  selection: 'Selection',
  cursor: 'Cursor',
  model: 'Model Centre',
};

/** Where a pivot came from; shown in the status bar while orbiting. */
export type PivotSource = 'set' | 'selection' | 'cursor' | 'model' | 'view';

export const PIVOT_SOURCE_LABELS: Record<PivotSource, string> = {
  set: 'the pivot you set',
  selection: 'the selection',
  cursor: 'the point under the cursor',
  model: 'the model centre',
  view: 'the view centre',
};

/** What lies under the cursor: model geometry, or the ground plane. */
export interface CursorHit {
  point: THREE.Vector3;
  kind: 'geometry' | 'ground';
}

export interface PivotInput {
  rule: OrbitAround;
  /** A pivot set deliberately (Alt+middle click or double-click the wheel). */
  custom?: THREE.Vector3 | null;
  /** Bounds of the selection, if anything is selected. */
  selection?: THREE.Box3 | null;
  /** What's under the cursor, if anything. */
  hit?: CursorHit | null;
  /** Bounds of all visible geometry; null when the model is empty. */
  model: THREE.Box3 | null;
  /** Whether a world point is on screen. */
  onScreen: (p: THREE.Vector3) => boolean;
  /** The camera's line of sight (ray through the screen centre). */
  viewAxis: THREE.Ray;
  /** Used when there's nothing to go by at all (empty model, nothing hit): the camera's target. */
  fallback: THREE.Vector3;
}

export interface Pivot {
  point: THREE.Vector3;
  source: PivotSource;
}

/**
 * A ground hit only counts if it's near the model: within half the model's size
 * (at least this many mm) of its bounding box. Far ground points made the old
 * orbit fling the part off screen.
 */
export const GROUND_NEAR_MODEL_MIN = 10;

/** True if a cursor hit is a sane thing to pivot on: geometry, or ground close to the model. */
export function usableHit(hit: CursorHit | null | undefined, model: THREE.Box3 | null): hit is CursorHit {
  if (!hit) return false;
  if (hit.kind === 'geometry' || !model) return true;
  const size = model.getSize(new THREE.Vector3());
  const margin = Math.max(0.5 * Math.max(size.x, size.y, size.z), GROUND_NEAR_MODEL_MIN);
  return model.distanceToPoint(hit.point) <= margin;
}

/**
 * The point under the cursor to orbit or zoom around: geometry as is; ground next to
 * the model moved onto the model's bounding box (its nearest point), if that's on
 * screen. So the point is always inside the model's box and visible, which is what
 * keeps the model in view (orbit and zoom both hold that point still on screen).
 */
export function cursorPoint(input: Pick<PivotInput, 'hit' | 'model' | 'onScreen'>): THREE.Vector3 | null {
  const { hit, model, onScreen } = input;
  if (!usableHit(hit, model)) return null;
  if (hit.kind === 'geometry' || !model) return hit.point.clone();
  const p = model.clampPoint(hit.point, new THREE.Vector3());
  return onScreen(p) ? p : null;
}

/**
 * The orbit pivot. Rules (in order):
 * 1. a pivot set deliberately wins;
 * 2. Selection / Auto: the centre of the selection's bounding box (Auto only while that
 *    centre is on screen, so it never swings an unseen point around);
 * 3. Cursor / Auto: the geometry point under the cursor (ground right next to the model
 *    counts, moved onto the model's box: see cursorPoint);
 * 4. otherwise the model centre if it's on screen, else the point of the model's box
 *    nearest the line of sight: always somewhere on the model, never empty space.
 * An empty model falls back to the cursor's ground point or the camera target.
 */
export function choosePivot(input: PivotInput): Pivot {
  const { rule, custom, selection, hit, model, onScreen } = input;
  if (custom) return { point: custom.clone(), source: 'set' };

  if ((rule === 'selection' || rule === 'auto') && selection && !selection.isEmpty()) {
    const c = selection.getCenter(new THREE.Vector3());
    if (rule === 'selection' || onScreen(c)) return { point: c, source: 'selection' };
  }
  if (rule === 'cursor' || rule === 'auto') {
    const p = cursorPoint(input);
    if (p) return { point: p, source: 'cursor' };
  }

  if (!model) {
    if (hit) return { point: hit.point.clone(), source: 'cursor' };
    return { point: input.fallback.clone(), source: 'view' };
  }
  return { point: modelFocus(model, onScreen, input.viewAxis), source: 'model' };
}

/**
 * Point to zoom toward with the wheel: the geometry under the cursor (zoom to cursor),
 * otherwise the pivot rule's point, so zooming over empty space or the far ground
 * heads for the model instead of the horizon.
 */
export function chooseZoomPoint(input: PivotInput): Pivot {
  const p = cursorPoint(input);
  if (p) return { point: p, source: 'cursor' };
  return choosePivot({ ...input, hit: null });
}

/**
 * Point a pan grabs (kept under the cursor): what's under the cursor if it's near the
 * model, else the pivot point. Grabbing far ground made the model move faster than
 * the cursor (pan overshoot).
 */
export function chooseGrabPoint(input: PivotInput): THREE.Vector3 {
  if (usableHit(input.hit, input.model)) return input.hit!.point.clone();
  return choosePivot({ ...input, hit: null }).point;
}

/**
 * The model centre if it's on screen; else the visible point of the model's box
 * nearest the line of sight (sampled on a lattice over the box, which is plenty for a
 * pivot); else, with nothing of the box on screen, its point nearest the line of sight.
 * An on-screen pivot is what keeps the model in view: orbit and zoom hold it still.
 */
export function modelFocus(model: THREE.Box3, onScreen: (p: THREE.Vector3) => boolean, viewAxis: THREE.Ray): THREE.Vector3 {
  const centre = model.getCenter(new THREE.Vector3());
  if (onScreen(centre)) return centre;
  const nearest = closestPointToRay(model, viewAxis);
  if (onScreen(nearest)) return nearest;
  let best: THREE.Vector3 | null = null;
  let bestDist = Infinity;
  const p = new THREE.Vector3();
  const { min, max } = model;
  for (let i = 0; i <= FOCUS_STEPS; i++)
    for (let j = 0; j <= FOCUS_STEPS; j++)
      for (let k = 0; k <= FOCUS_STEPS; k++) {
        p.set(
          THREE.MathUtils.lerp(min.x, max.x, i / FOCUS_STEPS),
          THREE.MathUtils.lerp(min.y, max.y, j / FOCUS_STEPS),
          THREE.MathUtils.lerp(min.z, max.z, k / FOCUS_STEPS),
        );
        const d = viewAxis.distanceSqToPoint(p);
        if (d < bestDist && onScreen(p)) {
          bestDist = d;
          best = p.clone();
        }
      }
  return best ?? nearest;
}

/** Lattice steps per box side for modelFocus (9^3 = 729 candidate points, once per drag). */
const FOCUS_STEPS = 8;

/**
 * Point of a box closest to a ray (alternating projections; both sets are convex so
 * this converges, and a few rounds are plenty for a pivot).
 */
export function closestPointToRay(box: THREE.Box3, ray: THREE.Ray): THREE.Vector3 {
  const p = box.getCenter(new THREE.Vector3());
  const onRay = new THREE.Vector3();
  for (let i = 0; i < 32; i++) {
    ray.closestPointToPoint(p, onRay);
    const next = box.clampPoint(onRay, new THREE.Vector3());
    if (next.distanceToSquared(p) < 1e-12) break;
    p.copy(next);
  }
  return p;
}
