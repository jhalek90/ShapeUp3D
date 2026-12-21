import * as THREE from 'three';
import type { StandardView } from './CameraController';
import { view } from './viewTheme';

// The orientation cube in the viewport's top-right corner: shows which way X/Y/Z
// point, click a face for that standard view, drag it to orbit. Drawn on its own
// small 2D canvas; the face maths below is pure so it's unit-tested.

interface FaceDef {
  view: StandardView;
  label: string;
  normal: THREE.Vector3Tuple;
}

/** Each face, named after the standard view that looks at it (Front looks along +Y at the -Y face). */
const FACES: FaceDef[] = [
  { view: 'top', label: 'Top', normal: [0, 0, 1] },
  { view: 'bottom', label: 'Bottom', normal: [0, 0, -1] },
  { view: 'front', label: 'Front', normal: [0, -1, 0] },
  { view: 'back', label: 'Back', normal: [0, 1, 0] },
  { view: 'right', label: 'Right', normal: [1, 0, 0] },
  { view: 'left', label: 'Left', normal: [-1, 0, 0] },
];

export interface CubeFace {
  view: StandardView;
  label: string;
  /** Corners on screen (px, y down). */
  points: { x: number; y: number }[];
  centre: { x: number; y: number };
  /** How squarely the face points at the viewer, 0..1. */
  facing: number;
}

/** World direction expressed in camera space (x right, y up, z toward the viewer). */
function toCamera(v: THREE.Vector3, inverse: THREE.Quaternion): THREE.Vector3 {
  return v.clone().applyQuaternion(inverse);
}

/**
 * The cube's visible faces for a camera orientation, back to front, projected
 * orthographically around (cx, cy) with half-size `half` px.
 */
export function viewCubeFaces(quaternion: THREE.Quaternion, cx: number, cy: number, half: number): CubeFace[] {
  const inv = quaternion.clone().invert();
  const faces: (CubeFace & { depth: number })[] = [];
  for (const f of FACES) {
    const n = new THREE.Vector3(...f.normal);
    const facing = toCamera(n, inv).z;
    if (facing <= 1e-3) continue;
    // Two in-face axes perpendicular to the normal.
    const a = Math.abs(n.z) > 0.5 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
    const b = n.clone().cross(a);
    const corners = [
      [1, 1],
      [-1, 1],
      [-1, -1],
      [1, -1],
    ].map(([s, t]) => toCamera(n.clone().addScaledVector(a, s!).addScaledVector(b, t!), inv));
    const points = corners.map((c) => ({ x: cx + c.x * half, y: cy - c.y * half }));
    const centre = toCamera(n, inv);
    faces.push({ view: f.view, label: f.label, points, centre: { x: cx + centre.x * half, y: cy - centre.y * half }, facing, depth: centre.z });
  }
  faces.sort((p, q) => p.depth - q.depth);
  return faces.map(({ depth: _depth, ...f }) => f);
}

/** The face under a screen point (front-most wins), or null. */
export function hitViewCube(faces: CubeFace[], x: number, y: number): CubeFace | null {
  for (let i = faces.length - 1; i >= 0; i--) if (insidePolygon(faces[i]!.points, x, y)) return faces[i]!;
  return null;
}

function insidePolygon(points: { x: number; y: number }[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i]!;
    const b = points[j]!;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Something drawn over the viewport that takes mouse input only where it's hit. */
export interface ViewportWidget {
  /** True if the point (viewport px) is on the widget; only then does it get the press. */
  hitTest(x: number, y: number): boolean;
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  /** Hover position, or null when the mouse is elsewhere. */
  hover(x: number | null, y?: number): void;
}

const SIZE = 120; // CSS px of the cube's canvas
const HALF = 27; // half the cube's edge in px
/** Cube centre within the canvas; the X/Y/Z triad sits in the bottom-left corner. */
const CUBE = { x: 66, y: 54 };
const TRIAD = { x: 20, y: 100, len: 15 };
const MARGIN = 8;
const DRAG_PX = 3;
/** Triad axes; colours are the view's axis colours (viewTheme.ts), read when drawn. */
const AXES: [THREE.Vector3Tuple, string, 'axisX' | 'axisY' | 'axisZ'][] = [
  [[1, 0, 0], 'X', 'axisX'],
  [[0, 1, 0], 'Y', 'axisY'],
  [[0, 0, 1], 'Z', 'axisZ'],
];

/**
 * The cube widget. It never takes pointer events itself (CSS pointer-events: none);
 * InputRouter asks hitTest() first, so clicks next to the cube still reach the tools.
 */
export class ViewCube implements ViewportWidget {
  readonly canvas = document.createElement('canvas');
  private readonly g: CanvasRenderingContext2D;
  private faces: CubeFace[] = [];
  private hovered: StandardView | null = null;
  private press: { x: number; y: number; dragging: boolean } | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly orientation: () => THREE.Quaternion,
    private readonly onView: (view: StandardView) => void,
    private readonly onOrbit: (dx: number, dy: number, phase: 'start' | 'move' | 'end') => void,
  ) {
    this.canvas.className = 'view-cube';
    this.canvas.style.width = `${SIZE}px`;
    this.canvas.style.height = `${SIZE}px`;
    container.append(this.canvas);
    const g = this.canvas.getContext('2d');
    if (!g) throw new Error('2D canvas not supported');
    this.g = g;
  }

  /** Top-left of the cube's canvas in viewport px. */
  private get origin(): { x: number; y: number } {
    return { x: this.container.clientWidth - SIZE - MARGIN, y: MARGIN };
  }

  hitTest(x: number, y: number): boolean {
    const o = this.origin;
    return hitViewCube(this.faces, x - o.x, y - o.y) !== null;
  }

  down(x: number, y: number): void {
    this.press = { x, y, dragging: false };
  }

  move(x: number, y: number): void {
    const p = this.press;
    if (!p) return;
    if (!p.dragging && Math.hypot(x - p.x, y - p.y) < DRAG_PX) return;
    if (!p.dragging) {
      p.dragging = true;
      this.onOrbit(0, 0, 'start');
    }
    this.onOrbit(x - p.x, y - p.y, 'move');
    p.x = x;
    p.y = y;
  }

  up(x: number, y: number): void {
    const p = this.press;
    this.press = null;
    if (!p) return;
    if (p.dragging) {
      this.onOrbit(0, 0, 'end');
      return;
    }
    const o = this.origin;
    const face = hitViewCube(this.faces, x - o.x, y - o.y);
    if (face) this.onView(face.view);
  }

  hover(x: number | null, y = 0): void {
    if (x === null) {
      this.hovered = null;
      return;
    }
    const o = this.origin;
    this.hovered = hitViewCube(this.faces, x - o.x, y - o.y)?.view ?? null;
  }

  get isHovered(): boolean {
    return this.hovered !== null || this.press !== null;
  }

  draw(): void {
    const dpr = window.devicePixelRatio || 1;
    const px = Math.round(SIZE * dpr);
    if (this.canvas.width !== px) {
      this.canvas.width = px;
      this.canvas.height = px;
    }
    const g = this.g;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, SIZE, SIZE);
    const q = this.orientation();
    this.faces = viewCubeFaces(q, CUBE.x, CUBE.y, HALF);
    const inv = q.clone().invert();
    const axes = AXES.map(([v, label, key]) => ({ dir: new THREE.Vector3(...v).applyQuaternion(inv), label, color: view[key] }));

    g.font = '600 11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const f of this.faces) {
      const hot = f.view === this.hovered;
      g.beginPath();
      f.points.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
      g.closePath();
      // Lit from the front: faces turned toward you are lighter.
      const shade = Math.round(view.cubeShadeBase + view.cubeShadeRange * f.facing);
      g.fillStyle = hot ? 'rgba(110, 165, 235, 0.97)' : `rgba(${shade}, ${shade}, ${Math.min(255, shade + 6)}, 0.95)`;
      g.fill();
      g.strokeStyle = view.cubeStroke;
      g.lineWidth = 1;
      g.stroke();
      if (f.facing > 0.2) {
        g.globalAlpha = Math.min(1, (f.facing - 0.2) * 4);
        g.fillStyle = hot ? '#fff' : view.cubeLabel;
        g.fillText(f.label, f.centre.x, f.centre.y);
        g.globalAlpha = 1;
      }
    }
    // The X/Y/Z triad: away-pointing axes first, so nearer ones draw over them.
    for (const a of [...axes].sort((p, q) => p.dir.z - q.dir.z)) this.axis(a.dir, a.label, a.color);
  }

  /** One axis of the corner triad, with its letter at the tip. */
  private axis(dir: THREE.Vector3, label: string, color: string): void {
    const g = this.g;
    const to = { x: TRIAD.x + dir.x * TRIAD.len, y: TRIAD.y - dir.y * TRIAD.len };
    g.save();
    g.strokeStyle = color;
    g.fillStyle = color;
    g.lineWidth = 2;
    g.lineCap = 'round';
    g.globalAlpha = dir.z < -0.2 ? 0.5 : 1;
    g.beginPath();
    g.moveTo(TRIAD.x, TRIAD.y);
    g.lineTo(to.x, to.y);
    g.stroke();
    if (Math.hypot(dir.x, dir.y) > 0.25) {
      g.font = 'bold 11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(label, TRIAD.x + dir.x * (TRIAD.len + 8), TRIAD.y - dir.y * (TRIAD.len + 8));
    }
    g.restore();
  }
}
