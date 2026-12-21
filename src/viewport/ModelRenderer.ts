import * as THREE from 'three';
import type { Transform } from '../core/affine';
import { instanceBounds } from '../core/groups';
import { Vec3 } from '../core/math';
import type { Edge, Face, Instance, Mesh, Vertex } from '../core/Mesh';
import { getMaterial, hexToInt } from '../core/materials';
import type { Model } from '../core/Model';
import { triangulateFace, triangulateFaceVertices } from '../core/triangulate';
import { onViewPalette, view } from './viewTheme';

// SketchUp's default style: white-ish front faces, blue-grey back faces, black edges.
// Face colours are model colours (same in every theme); edge and highlight colours come
// from the view palette (viewTheme.ts): edges with no face sit on the background, so the
// dark theme draws those light.
const FRONT_COLOR = 0xf4f4f2;
const BACK_COLOR = 0x9eafbd;
/** Opacity of everything outside the group being edited. */
const FADED_OPACITY = 0.3;

export type HighlightLayer = 'selection' | 'hover';
const HIGHLIGHT_OPACITY: Record<HighlightLayer, number> = { selection: 0.32, hover: 0.18 };

interface Highlight {
  faceMaterial: THREE.MeshBasicMaterial;
  edgeMaterial: THREE.LineBasicMaterial;
  faceIds: Set<number>;
  edgeIds: Set<number>;
  instanceIds: Set<number>;
  faces: THREE.BufferGeometry;
  edges: THREE.BufferGeometry;
}

/**
 * Painted faces: the front side shows the material's colour through a per-vertex
 * colour attribute, so any number of colours costs nothing extra. Triangles are
 * sorted matte first, then satin, into two draw groups: matte uses the default
 * (Lambert) shading, satin a Phong material with a soft highlight. The back side
 * keeps the back colour.
 */
const SATIN_SHININESS = 24;
const SATIN_SPECULAR = 0x303030;

interface Buffers {
  positions: number[];
  normals: number[];
  colors: number[];
}
interface LayerData {
  matte: Buffers;
  satin: Buffers;
  edges: number[];
  /** Edges with no face. */
  loose: number[];
}
const newLayerData = (): LayerData => ({
  matte: { positions: [], normals: [], colors: [] },
  satin: { positions: [], normals: [], colors: [] },
  edges: [],
  loose: [],
});

/** Linear-space RGB of a material (or the default front colour), cached. */
const colourCache = new Map<string | null, [number, number, number]>();
function linearColour(material: string | null): [number, number, number] {
  let c = colourCache.get(material);
  if (!c) {
    const m = getMaterial(material);
    const col = new THREE.Color().setHex(m ? hexToInt(m.colour) : FRONT_COLOR);
    c = [col.r, col.g, col.b];
    colourCache.set(material, c);
  }
  return c;
}

/** Face and edge buffers for one style (normal, or faded outside the open group). */
interface Layer {
  faces: THREE.BufferGeometry;
  edges: THREE.BufferGeometry;
  loose: THREE.BufferGeometry;
}
const newLayer = (): Layer => ({ faces: new THREE.BufferGeometry(), edges: new THREE.BufferGeometry(), loose: new THREE.BufferGeometry() });

/**
 * Keeps three.js geometry in sync with the model: the mesh being edited and
 * everything inside it normally, everything else (when inside a group) faded.
 * Highlights mark faces/edges of the active mesh, and groups by their bounding box.
 */
export class ModelRenderer {
  private readonly normal: Layer = newLayer();
  private readonly faded: Layer = newLayer();
  private hoverTint: string | null = null;
  private builtVersion = -1;
  private readonly highlights = new Map<HighlightLayer, Highlight>();
  private highlightsDirty = false;

  constructor(
    private readonly model: Model,
    root: THREE.Group,
  ) {
    // Faces are pushed back slightly in depth so edges drawn on them always win.
    const common = (opacity: number) => ({
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      transparent: opacity < 1,
      opacity,
      depthWrite: opacity === 1,
    });
    const faceMaterial = (color: number, side: THREE.Side, opacity = 1) => new THREE.MeshLambertMaterial({ color, side, ...common(opacity) });
    const edgeMaterials: THREE.LineBasicMaterial[] = [];
    const looseMaterials: THREE.LineBasicMaterial[] = [];
    const add = (layer: Layer, opacity: number, name: string) => {
      // Front: [matte, satin] by draw group, coloured per vertex. Back: one material (groups ignored).
      const frontMaterials = [
        new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, side: THREE.FrontSide, ...common(opacity) }),
        new THREE.MeshPhongMaterial({ color: 0xffffff, vertexColors: true, side: THREE.FrontSide, shininess: SATIN_SHININESS, specular: SATIN_SPECULAR, ...common(opacity) }),
      ];
      const front = new THREE.Mesh(layer.faces, frontMaterials);
      const back = new THREE.Mesh(layer.faces, faceMaterial(BACK_COLOR, THREE.BackSide, opacity));
      const lineMaterial = (into: THREE.LineBasicMaterial[]) => {
        const m = new THREE.LineBasicMaterial({ transparent: opacity < 1, opacity });
        into.push(m);
        return m;
      };
      const edges = new THREE.LineSegments(layer.edges, lineMaterial(edgeMaterials));
      const loose = new THREE.LineSegments(layer.loose, lineMaterial(looseMaterials));
      edges.raycast = () => {}; // picking hits faces; edges are found by the inference engine
      loose.raycast = () => {};
      front.name = `${name}-front`;
      back.name = `${name}-back`;
      edges.name = `${name}-edges`;
      loose.name = `${name}-loose-edges`;
      root.add(front, back, edges, loose);
    };
    add(this.normal, 1, 'model');
    add(this.faded, FADED_OPACITY, 'faded');

    // Highlights draw over faces (no depth offset) and over edges (later render order).
    for (const layer of ['hover', 'selection'] as const) {
      const faces = new THREE.BufferGeometry();
      const edgeGeo = new THREE.BufferGeometry();
      const faceMesh = new THREE.Mesh(
        faces,
        new THREE.MeshBasicMaterial({ transparent: true, opacity: HIGHLIGHT_OPACITY[layer], depthWrite: false, side: THREE.DoubleSide }),
      );
      const edgeLines = new THREE.LineSegments(edgeGeo, new THREE.LineBasicMaterial());
      // Selected faces get stripes of the highlight blue and white, so the selection
      // reads on every colour (blue on a blue face, white on a white one).
      if (layer === 'selection') {
        faceMesh.material.onBeforeCompile = (shader) => {
          shader.fragmentShader = shader.fragmentShader.replace(
            '#include <dithering_fragment>',
            '#include <dithering_fragment>\n  if (mod(floor((gl_FragCoord.x + gl_FragCoord.y) / 4.0), 2.0) < 1.0) gl_FragColor = vec4(1.0, 1.0, 1.0, 0.35);',
          );
        };
      }
      faceMesh.renderOrder = layer === 'selection' ? 2 : 1;
      edgeLines.renderOrder = layer === 'selection' ? 4 : 3;
      faceMesh.raycast = () => {};
      edgeLines.raycast = () => {};
      root.add(faceMesh, edgeLines);
      this.highlights.set(layer, { faceMaterial: faceMesh.material, edgeMaterial: edgeLines.material, faceIds: new Set(), edgeIds: new Set(), instanceIds: new Set(), faces, edges: edgeGeo });
    }
    onViewPalette(() => {
      for (const m of edgeMaterials) m.color.set(view.edge);
      for (const m of looseMaterials) m.color.set(view.looseEdge);
      for (const [layer, h] of this.highlights) {
        h.faceMaterial.color.set(view[layer]);
        h.edgeMaterial.color.set(view[layer]);
      }
      this.setHoverColor(this.hoverTint);
    });
    this.update();
  }

  /** Highlights faces, edges and instances of the active mesh (by id, so it survives rebuilds). */
  setHighlight(layer: HighlightLayer, faces: Iterable<Face>, edges: Iterable<Edge>, instances: Iterable<Instance> = []): void {
    const h = this.highlights.get(layer)!;
    h.faceIds = new Set([...faces].map((f) => f.id));
    h.edgeIds = new Set([...edges].map((e) => e.id));
    h.instanceIds = new Set([...instances].map((i) => i.id));
    this.highlightsDirty = true;
  }

  /**
   * Tints the hover highlight with a colour (the Paint Bucket's preview of the
   * current colour), or back to the normal hover blue with null.
   */
  setHoverColor(hex: string | null): void {
    this.hoverTint = hex;
    const m = this.highlights.get('hover')!.faceMaterial;
    m.color.set(hex ?? view.hover);
    m.opacity = hex ? 0.6 : HIGHLIGHT_OPACITY.hover;
  }

  /** Rebuilds GPU buffers if the model changed since the last call. Cheap otherwise. */
  update(): void {
    if (this.model.version === this.builtVersion) {
      if (this.highlightsDirty) this.updateHighlights();
      return;
    }
    this.builtVersion = this.model.version;
    const model = this.model;
    const path = model.editPath;
    const normal = newLayerData();
    const faded = newLayerData();
    model.traverse((mesh, toWorld, instances) => {
      // Normal: the open group and anything inside it. Faded: everything else.
      const inside = instances.length >= path.length && path.every((id, i) => instances[i]!.id === id);
      // Unpainted faces show the innermost painted group's colour.
      let inherited: string | null = null;
      for (let i = instances.length - 1; i >= 0 && !inherited; i--) inherited = instances[i]!.material ?? null;
      appendMesh(mesh, toWorld, inherited, inside ? normal : faded);
    });
    setBuffers(this.normal, normal);
    setBuffers(this.faded, faded);
    this.updateHighlights();
  }

  private updateHighlights(): void {
    this.highlightsDirty = false;
    const mesh = this.model.active;
    for (const h of this.highlights.values()) {
      const tris: number[] = [];
      for (const id of h.faceIds) {
        const f = mesh.faces.get(id);
        if (!f) continue;
        for (const tri of triangulateFace(f)) for (const p of tri) tris.push(p.x, p.y, p.z);
      }
      h.faces.setAttribute('position', new THREE.Float32BufferAttribute(tris, 3));
      h.faces.computeBoundingSphere();
      const lines: number[] = [];
      for (const id of h.edgeIds) {
        const e = mesh.edges.get(id);
        if (!e) continue;
        lines.push(e.v0.pos.x, e.v0.pos.y, e.v0.pos.z, e.v1.pos.x, e.v1.pos.y, e.v1.pos.z);
      }
      // Groups and components: their bounding box.
      for (const id of h.instanceIds) {
        const inst = mesh.instances.get(id);
        const b = inst && instanceBounds(this.model, inst);
        if (b) pushBox(lines, b.min, b.max);
      }
      h.edges.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
      h.edges.computeBoundingSphere();
    }
  }
}

function appendMesh(mesh: Mesh, t: Transform, inherited: string | null, out: LayerData): void {
  const identity = t.isIdentity();
  const pos = (p: Vec3) => (identity ? p : t.apply(p));
  const smooth = new SmoothNormals();
  // A mirrored group/component: its triangles wind the other way in world space,
  // so reverse them to keep front faces in front (normals are mirrored by applyDir).
  const flip = !identity && t.isMirroring();
  for (const face of mesh.faces.values()) {
    const material = face.material ?? inherited;
    const buf = getMaterial(material)?.finish === 'satin' ? out.satin : out.matte;
    const [r, g, b] = linearColour(material);
    for (const tri of triangulateFaceVertices(face)) {
      if (flip) tri.reverse();
      for (const v of tri) {
        const p = pos(v.pos);
        const n = identity ? smooth.at(face, v) : t.applyDir(smooth.at(face, v)).normalize();
        buf.positions.push(p.x, p.y, p.z);
        buf.normals.push(n.x, n.y, n.z);
        buf.colors.push(r, g, b);
      }
    }
  }
  for (const e of mesh.edges.values()) {
    if (e.hidden || e.soft) continue;
    const a = pos(e.v0.pos);
    const b = pos(e.v1.pos);
    (e.faces.size > 0 ? out.edges : out.loose).push(a.x, a.y, a.z, b.x, b.y, b.z);
  }
}

function setBuffers(layer: Layer, data: LayerData): void {
  const join = (key: keyof Buffers) => {
    const a = data.matte[key];
    const b = data.satin[key];
    const out = new Float32Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return new THREE.BufferAttribute(out, 3);
  };
  layer.faces.setAttribute('position', join('positions'));
  layer.faces.setAttribute('normal', join('normals'));
  layer.faces.setAttribute('color', join('colors'));
  const matteCount = data.matte.positions.length / 3;
  layer.faces.clearGroups();
  layer.faces.addGroup(0, matteCount, 0);
  layer.faces.addGroup(matteCount, data.satin.positions.length / 3, 1);
  layer.faces.computeBoundingBox();
  layer.faces.computeBoundingSphere();
  layer.edges.setAttribute('position', new THREE.Float32BufferAttribute(data.edges, 3));
  layer.edges.computeBoundingBox();
  layer.edges.computeBoundingSphere();
  layer.loose.setAttribute('position', new THREE.Float32BufferAttribute(data.loose, 3));
  layer.loose.computeBoundingBox();
  layer.loose.computeBoundingSphere();
}

/** The 12 edges of an axis-aligned box, as line-segment coordinates. */
function pushBox(out: number[], a: Vec3, b: Vec3): void {
  const c = (i: number) => new Vec3(i & 1 ? b.x : a.x, i & 2 ? b.y : a.y, i & 4 ? b.z : a.z);
  const pairs = [
    [0, 1], [1, 3], [3, 2], [2, 0],
    [4, 5], [5, 7], [7, 6], [6, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ]; // prettier-ignore
  for (const [i, j] of pairs) {
    const p = c(i!);
    const q = c(j!);
    out.push(p.x, p.y, p.z, q.x, q.y, q.z);
  }
}

/**
 * Shading normals: a face's own normal, except at vertices where it meets other
 * faces across smooth edges (e.g. the sides of a cylinder), where the normals of
 * that whole smooth patch around the vertex are averaged so it shades as one surface.
 */
class SmoothNormals {
  private readonly cache = new Map<string, Vec3>();

  at(face: Face, v: Vertex): Vec3 {
    let hasSmooth = false;
    for (const e of v.edges) if (e.smooth && e.faces.has(face)) hasSmooth = true;
    if (!hasSmooth) return face.normal;
    const key = `${face.id}:${v.id}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    // Faces around v reachable from `face` by crossing smooth edges at v.
    const patch = new Set<Face>([face]);
    const stack = [face];
    while (stack.length > 0) {
      const f = stack.pop()!;
      for (const e of v.edges) {
        if (!e.smooth || !e.faces.has(f)) continue;
        for (const g of e.faces) {
          // Only blend faces that roughly agree (not folded back on each other).
          if (!patch.has(g) && g.normal.dot(face.normal) > 0) {
            patch.add(g);
            stack.push(g);
          }
        }
      }
    }
    let sum = new Vec3();
    for (const f of patch) sum = sum.add(f.normal);
    const n = sum.normalize();
    for (const f of patch) this.cache.set(`${f.id}:${v.id}`, n);
    return n;
  }
}
