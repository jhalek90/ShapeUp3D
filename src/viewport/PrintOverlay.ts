import * as THREE from 'three';
import type { Triangle } from '../core/stl';

export type PrintOverlayLayer = 'wall' | 'overhang';

/** Thin walls red, overhangs orange (as in slicers' preview colours). */
const COLORS: Record<PrintOverlayLayer, number> = { wall: 0xe02424, overhang: 0xf08c00 };

/**
 * Coloured patches drawn over the model's faces for the print checks (Print menu):
 * world-space triangles, pulled toward the camera in depth so they sit on the faces
 * they mark without z-fighting, and ignored by picking.
 */
export class PrintOverlay {
  private readonly meshes = new Map<PrintOverlayLayer, THREE.Mesh>();

  constructor(scene: THREE.Scene) {
    for (const layer of ['wall', 'overhang'] as const) {
      const mesh = new THREE.Mesh(
        new THREE.BufferGeometry(),
        new THREE.MeshBasicMaterial({
          color: COLORS[layer],
          transparent: true,
          opacity: 0.7,
          side: THREE.DoubleSide,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -4,
        }),
      );
      mesh.name = `print-${layer}`;
      mesh.renderOrder = 5;
      mesh.raycast = () => {};
      mesh.visible = false;
      scene.add(mesh);
      this.meshes.set(layer, mesh);
    }
  }

  set(layer: PrintOverlayLayer, triangles: readonly Triangle[]): void {
    const mesh = this.meshes.get(layer)!;
    const pos = new Float32Array(triangles.length * 9);
    triangles.forEach((t, i) => t.forEach((p, j) => pos.set([p.x, p.y, p.z], i * 9 + j * 3)));
    mesh.geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    mesh.geometry.computeBoundingSphere();
    mesh.visible = triangles.length > 0;
  }

  clear(layer?: PrintOverlayLayer): void {
    for (const l of layer ? [layer] : (['wall', 'overhang'] as const)) this.set(l, []);
  }

  get visible(): boolean {
    return [...this.meshes.values()].some((m) => m.visible);
  }
}
