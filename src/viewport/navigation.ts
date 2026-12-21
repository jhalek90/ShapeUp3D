import type * as THREE from 'three';
import type { CameraController } from './CameraController';

export type NavMode = 'orbit' | 'pan' | 'zoom';

/** Zoom factor per pixel of vertical drag (Zoom tool). */
const DRAG_ZOOM_RATE = 0.005;
/** Zoom factor per wheel pixel; one notch (~100px) is ~22%. */
const WHEEL_ZOOM_RATE = 0.002;

/** The points one drag works with, all fixed when the drag starts. */
export interface NavAnchors {
  /** Orbit turns around this. */
  pivot: THREE.Vector3;
  /** Pan keeps this under the cursor. */
  grab: THREE.Vector3;
  /** Zoom (the Zoom tool's drag) scales about this. */
  zoom: THREE.Vector3;
}

/**
 * One navigation drag (middle mouse, or the Orbit/Pan/Zoom tools). The anchors
 * are chosen when the drag starts (see pivot.ts) and stay locked for the whole
 * drag. The mode may change mid-drag (e.g. holding Shift switches orbit to pan).
 */
export class NavDrag {
  private x: number;
  private y: number;
  readonly anchors: NavAnchors;

  constructor(
    private readonly camera: CameraController,
    x: number,
    y: number,
    anchors: THREE.Vector3 | NavAnchors,
  ) {
    this.x = x;
    this.y = y;
    this.anchors = 'pivot' in anchors ? anchors : { pivot: anchors, grab: anchors, zoom: anchors };
  }

  /** The orbit pivot (kept for callers of the single-anchor form). */
  get anchor(): THREE.Vector3 {
    return this.anchors.pivot;
  }

  move(x: number, y: number, mode: NavMode): void {
    const dx = x - this.x;
    const dy = y - this.y;
    this.x = x;
    this.y = y;
    if (dx === 0 && dy === 0) return;
    switch (mode) {
      case 'orbit':
        this.camera.orbit(dx, dy, this.anchors.pivot);
        break;
      case 'pan':
        this.camera.pan(dx, dy, this.camera.depthOf(this.anchors.grab));
        break;
      case 'zoom':
        // Drag up to zoom in.
        this.camera.zoomAt(this.anchors.zoom, Math.exp(dy * DRAG_ZOOM_RATE));
        break;
    }
  }
}

/** Zooms toward `point` for a wheel event's deltaY (in pixels). */
export function wheelZoom(camera: CameraController, point: THREE.Vector3, deltaY: number): void {
  camera.zoomAt(point, Math.exp(deltaY * WHEEL_ZOOM_RATE));
}
