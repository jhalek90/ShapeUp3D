import * as THREE from 'three';
import type { LostReason } from './CameraController';
import { NavDrag, wheelZoom, type NavMode } from './navigation';
import type { Overlay } from './Overlay';
import {
  ORBIT_AROUND_LABELS,
  PIVOT_SOURCE_LABELS,
  chooseGrabPoint,
  choosePivot,
  chooseZoomPoint,
  type CursorHit,
  type OrbitAround,
  type Pivot,
  type PivotInput,
} from './pivot';
import type { Viewport } from './Viewport';

// Glue between mouse input and the camera: picks pivots with the rules in pivot.ts,
// draws the pivot marker, shows what the orbit turns around in the status bar, and
// shows the "find your model" hint. See docs/camera.md.

export interface NavSettings {
  orbitAround: OrbitAround;
  showPivot: boolean;
}

const STORAGE_KEY = 'shapeup3d.camera';
const DEFAULTS: NavSettings = { orbitAround: 'auto', showPivot: true };
/** How long the pivot marker takes to fade after the orbit ends. */
const MARKER_FADE_MS = 700;
/** The lost-model hint appears only after the model has been lost this long (no flicker mid-drag). */
const LOST_DELAY_MS = 500;

const LOST_TEXT: Record<LostReason, string> = {
  offscreen: 'Your model is off screen.',
  behind: 'Your model is behind the camera.',
  far: 'Your model is very far away.',
  tiny: 'Your model is too small to see from here.',
  clipped: 'Your model is clipped from view.',
};

export class Navigator {
  readonly settings: NavSettings;
  /** Status-bar text while navigating (null restores the tool's hint). */
  onHint: (text: string | null) => void = () => {};
  /** A lasting status-bar message (replaces the tool's hint). */
  onMessage: (text: string) => void = () => {};
  /** "Find my model": the app zooms to extents. */
  onFind: () => void = () => {};

  private custom: THREE.Vector3 | null = null;
  private drag: { nav: NavDrag; pivot: Pivot; mode: NavMode } | null = null;
  private marker: { point: THREE.Vector3; fadeFrom: number | null } | null = null;
  private lostSince: number | null = null;
  /** Accumulated view-cube drag, fed to NavDrag as a cursor position. */
  private dragPos = { x: 0, y: 0 };
  private readonly hintButton: HTMLButtonElement;

  constructor(
    private readonly viewport: Viewport,
    /** Bounds of the current selection, or null if nothing is selected. */
    private readonly selectionBox: () => THREE.Box3 | null,
  ) {
    this.settings = loadSettings();
    this.hintButton = document.createElement('button');
    this.hintButton.className = 'find-model';
    this.hintButton.hidden = true;
    this.hintButton.addEventListener('click', () => {
      this.hintButton.hidden = true;
      this.onFind();
    });
    viewport.container.append(this.hintButton);
  }

  private get camera() {
    return this.viewport.camera;
  }

  // ---- Settings ------------------------------------------------------------

  setOrbitAround(rule: OrbitAround): void {
    this.settings.orbitAround = rule;
    this.custom = null;
    saveSettings(this.settings);
    this.onMessage(`Orbit around: ${ORBIT_AROUND_LABELS[rule]}.`);
  }

  setShowPivot(show: boolean): void {
    this.settings.showPivot = show;
    saveSettings(this.settings);
  }

  /** Forgets a pivot set with Alt+middle click / double-click (selection change, Zoom Extents, Home). */
  clearPivot(): void {
    this.custom = null;
  }

  get customPivot(): THREE.Vector3 | null {
    return this.custom?.clone() ?? null;
  }

  // ---- Pivot rules ---------------------------------------------------------

  private input(hit: CursorHit | null): PivotInput {
    const cam = this.camera;
    return {
      rule: this.settings.orbitAround,
      custom: this.custom,
      selection: this.selectionBox(),
      hit,
      model: cam.modelBounds,
      onScreen: (p) => cam.isOnScreen(p),
      viewAxis: new THREE.Ray(cam.position.clone(), cam.forward),
      fallback: cam.target,
    };
  }

  /** The orbit pivot for a press at `ndc` (null = no cursor, e.g. the view cube). */
  pivotAt(ndc: THREE.Vector2 | null): Pivot {
    return choosePivot(this.input(ndc ? this.viewport.pickHit(ndc) : null));
  }

  // ---- Drags ---------------------------------------------------------------

  /** Starts an orbit/pan/zoom drag; the pivot is chosen now and locked until endDrag. */
  beginDrag(x: number, y: number, ndc: THREE.Vector2, mode: NavMode): void {
    const hit = this.viewport.pickHit(ndc);
    const input = this.input(hit);
    const pivot = choosePivot(input);
    const zoom = chooseZoomPoint(input).point;
    const grab = chooseGrabPoint(input);
    this.drag = { nav: new NavDrag(this.camera, x, y, { pivot: pivot.point, grab, zoom }), pivot, mode };
    this.showMode(mode);
  }

  get isDragging(): boolean {
    return this.drag !== null;
  }

  move(x: number, y: number, mode: NavMode): void {
    const d = this.drag;
    if (!d) return;
    if (mode !== d.mode) {
      d.mode = mode;
      this.showMode(mode);
    }
    d.nav.move(x, y, mode);
  }

  endDrag(): void {
    if (!this.drag) return;
    this.drag = null;
    if (this.marker) this.marker.fadeFrom = performance.now();
    this.onHint(null);
  }

  private showMode(mode: NavMode): void {
    const d = this.drag!;
    if (mode === 'orbit') {
      this.marker = { point: d.pivot.point.clone(), fadeFrom: null };
      this.onHint(`Orbiting around ${PIVOT_SOURCE_LABELS[d.pivot.source]}. Alt+middle-click sets the pivot; Shift+Z finds the model.`);
    } else {
      if (this.marker) this.marker.fadeFrom ??= performance.now();
      this.onHint(mode === 'pan' ? 'Panning.' : 'Zooming.');
    }
  }

  /** Orbits by a drag on the view cube, around the pivot rule's point (no cursor). */
  cubeOrbit(dx: number, dy: number, phase: 'start' | 'move' | 'end'): void {
    if (phase === 'start') {
      const pivot = this.pivotAt(null);
      this.drag = { nav: new NavDrag(this.camera, 0, 0, pivot.point), pivot, mode: 'orbit' };
      this.showMode('orbit');
      this.dragPos = { x: 0, y: 0 };
    } else if (phase === 'move' && this.drag) {
      this.dragPos.x += dx;
      this.dragPos.y += dy;
      this.drag.nav.move(this.dragPos.x, this.dragPos.y, 'orbit');
    } else if (phase === 'end') this.endDrag();
  }

  wheel(ndc: THREE.Vector2, deltaY: number): void {
    const point = chooseZoomPoint(this.input(this.viewport.pickHit(ndc))).point;
    wheelZoom(this.camera, point, deltaY);
  }

  /**
   * Alt+middle click / double-click the wheel: pivot on the geometry under the cursor
   * from now on (until the selection changes, Zoom Extents or Home). Over empty space
   * it goes back to the "Orbit around" rule. Returns the new pivot, if any.
   */
  setPivotAt(ndc: THREE.Vector2): THREE.Vector3 | null {
    const hit = this.viewport.pickHit(ndc);
    if (hit?.kind !== 'geometry') {
      this.custom = null;
      this.onMessage(`Pivot cleared: orbiting follows "Orbit around: ${ORBIT_AROUND_LABELS[this.settings.orbitAround]}" again.`);
      return null;
    }
    this.custom = hit.point.clone();
    this.onMessage('Pivot set: orbiting turns around this point until the selection changes, Zoom Extents or Home.');
    this.marker = { point: hit.point.clone(), fadeFrom: performance.now() + 400 };
    return this.custom.clone();
  }

  // ---- Per frame -----------------------------------------------------------

  /** Draws the pivot marker (and a faint dot for a set pivot). */
  draw(overlay: Overlay, now: number): void {
    if (!this.settings.showPivot) return;
    const m = this.marker;
    if (m) {
      const alpha = m.fadeFrom === null ? 1 : 1 - (now - m.fadeFrom) / MARKER_FADE_MS;
      if (alpha <= 0) this.marker = null;
      else overlay.pivot(m.point, Math.min(1, alpha));
    }
    if (this.custom && !this.drag) overlay.pivot(this.custom, 0.45, true);
  }

  /** Shows or hides the "find your model" hint. */
  updateLostHint(now: number): void {
    const cam = this.camera;
    const reason = this.drag || cam.isAnimating ? null : cam.lostReason();
    if (!reason) {
      this.lostSince = null;
      this.hintButton.hidden = true;
      return;
    }
    this.lostSince ??= now;
    if (now - this.lostSince < LOST_DELAY_MS) return;
    const text = `${LOST_TEXT[reason]} Press Shift+Z (or click here) to find it.`;
    if (this.hintButton.textContent !== text) this.hintButton.textContent = text;
    this.hintButton.hidden = false;
  }
}

function loadSettings(): NavSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<NavSettings>;
    const rule = raw.orbitAround && raw.orbitAround in ORBIT_AROUND_LABELS ? raw.orbitAround : DEFAULTS.orbitAround;
    return { orbitAround: rule, showPivot: typeof raw.showPivot === 'boolean' ? raw.showPivot : DEFAULTS.showPivot };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings(s: NavSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Private mode / storage full: the setting just isn't remembered.
  }
}
