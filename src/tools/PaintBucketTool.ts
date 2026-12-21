import { getMaterial, materialId, type Finish } from '../core/materials';
import type { Face, Instance } from '../core/Mesh';
import { connectedSameMaterial, contextMaterial, facesWithMaterial, paintFaces, paintInstances } from '../core/paint';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

/** The Paint Bucket's current colour, shared with the palette panel. */
export class PaintSettings {
  /** Palette colour id, or null to clear colours (back to the default). */
  colour: string | null = 'red';
  finish: Finish = 'matte';
  /** Next click samples a colour instead of painting (the eyedropper button). */
  eyedropper = false;
  private readonly listeners = new Set<() => void>();

  /** The material id painted (null = clear). */
  get material(): string | null {
    return this.colour ? materialId(this.colour, this.finish) : null;
  }

  set(changes: Partial<Pick<PaintSettings, 'colour' | 'finish' | 'eyedropper'>>): void {
    Object.assign(this, changes);
    for (const fn of this.listeners) fn();
  }

  /** Takes a material id (from the eyedropper): its colour and finish. */
  setMaterial(id: string | null): void {
    const m = getMaterial(id);
    this.set(m ? { colour: m.colourId, finish: m.finish, eyedropper: false } : { colour: null, eyedropper: false });
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

const HINT =
  'Click a face or group to paint it. Shift = connected faces of the same colour, Ctrl = every face of that colour here, Alt = pick up a colour. Double-click a group to paint inside it.';

/**
 * Paint Bucket (SketchUp's, with its modifier keys): click a face to paint it, or a
 * group/component to paint the whole thing (instance colour; double-click to go
 * inside and paint single faces). Shift paints the connected faces that share the
 * clicked face's colour, Ctrl every face with that colour in the group being edited,
 * Alt samples a colour.
 */
export class PaintBucketTool implements Tool {
  readonly id = 'paint';
  readonly name = 'Paint Bucket';
  // B (SketchUp's Paint Bucket) is Subtract here; X would start typing a measurement ("3x").
  readonly shortcut = 'Shift+B';

  private ctx!: ToolContext;
  private lastInstancePaint: { id: number; time: number } | null = null;
  private lastEvent: ToolPointerEvent | null = null;
  private active = false;

  constructor(
    private readonly settings: PaintSettings,
    private readonly setHoverColour: (hex: string | null) => void,
  ) {
    settings.onChange(() => this.refreshHover());
  }

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    this.active = true;
    ctx.setCursor('crosshair');
    ctx.setStatus(HINT);
  }

  deactivate(): void {
    this.active = false;
    this.ctx.highlight();
    this.setHoverColour(null);
    this.lastEvent = null;
  }

  cancel(): void {
    this.settings.set({ eyedropper: false });
  }

  keyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Escape' && this.ctx.model.activeDefinition) {
      this.ctx.model.exit();
      return true;
    }
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') this.refreshHover(e);
    // Alt alone would focus the browser's menu bar on some systems.
    return e.key === 'Alt';
  }

  keyUp(e: KeyboardEvent): boolean {
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') this.refreshHover(e);
    return e.key === 'Alt';
  }

  pointerMove(e: ToolPointerEvent): void {
    this.lastEvent = e;
    this.showHover(e);
  }

  pointerDown(e: ToolPointerEvent): void {
    // The second press of a double-click is handled by doubleClick (go inside).
    if (e.button !== 0 || e.clicks > 1) return;
    if (e.altKey || this.settings.eyedropper) {
      this.sample(e);
      return;
    }
    const target = this.targetAt(e);
    if (!target) {
      this.ctx.setStatus('Click a face, group or component to paint it.');
      return;
    }
    const material = this.settings.material;
    const label = material ? (getMaterial(material)?.name ?? material) : 'the default';
    if (target.instance) {
      const id = target.instance.id;
      const changed = this.ctx.model.transact('Paint', (m) => paintInstances([m.instances.get(id)!].filter(Boolean), material));
      this.lastInstancePaint = changed ? { id, time: performance.now() } : null;
      this.ctx.setStatus(`Painted the ${this.instanceKind(target.instance)} ${label}. Double-click it to paint single faces inside.`);
    } else {
      const ids = target.faces.map((f) => f.id);
      this.ctx.model.transact('Paint', (m) => paintFaces(ids.map((i) => m.faces.get(i)!).filter(Boolean), material));
      this.ctx.setStatus(`Painted ${ids.length} face${ids.length === 1 ? '' : 's'} ${label}.`);
    }
    this.showHover(e);
  }

  doubleClick(e: ToolPointerEvent): void {
    const target = this.targetAt(e);
    if (!target?.instance) return;
    // The first click of the double-click painted the whole group: take that back, then go inside.
    const last = this.lastInstancePaint;
    if (last && last.id === target.instance.id && performance.now() - last.time < 800 && this.ctx.model.undoName === 'Paint') this.ctx.model.undo();
    this.lastInstancePaint = null;
    if (!this.ctx.model.enter(target.instance.id)) return;
    this.ctx.setStatus(`Painting inside ${this.ctx.model.activeDefinition?.name ?? 'the group'}. Esc closes it.`);
  }

  /** What a click would paint: faces of the active mesh, or a group/component. */
  private targetAt(e: Pick<ToolPointerEvent, 'x' | 'y' | 'ndc' | 'shiftKey' | 'ctrlKey'>): { faces: Face[]; instance?: Instance } | null {
    const hit = this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) }, 'face');
    const mesh = this.ctx.model.active;
    if (hit?.instance !== undefined) {
      const instance = mesh.instances.get(hit.instance);
      return instance ? { faces: [], instance } : null;
    }
    const face = hit?.face;
    if (!face) return null;
    if (e.ctrlKey) return { faces: facesWithMaterial(mesh, face.material) };
    if (e.shiftKey) return { faces: connectedSameMaterial(mesh, face) };
    return { faces: [face] };
  }

  private sample(e: ToolPointerEvent): void {
    const s = this.ctx.inference.sampleColour({ ray: this.ctx.viewport.ray(e.ndc) });
    if (!s) {
      this.ctx.setStatus('Alt+click a face to pick up its colour.');
      return;
    }
    const material = s.material ?? (s.active ? contextMaterial(this.ctx.model) : null);
    this.settings.setMaterial(material);
    this.ctx.setStatus(`Picked up ${material ? (getMaterial(material)?.name ?? material) : 'the default (no colour)'}.`);
  }

  private instanceKind(i: Instance): string {
    return this.ctx.model.definitions.get(i.definition)?.kind === 'component' ? 'component' : 'group';
  }

  private refreshHover(keys?: KeyboardEvent): void {
    if (!this.active || !this.lastEvent) return;
    const e = this.lastEvent;
    this.showHover(keys ? { ...e, shiftKey: keys.shiftKey, ctrlKey: keys.ctrlKey, altKey: keys.altKey } : e);
  }

  /** Highlights what a click would paint, tinted with the current colour. */
  private showHover(e: Pick<ToolPointerEvent, 'x' | 'y' | 'ndc' | 'shiftKey' | 'ctrlKey' | 'altKey'>): void {
    const sampling = e.altKey || this.settings.eyedropper;
    this.ctx.setCursor(sampling ? 'copy' : 'crosshair');
    const target = sampling ? null : this.targetAt(e);
    const m = getMaterial(this.settings.material);
    this.setHoverColour(m ? m.colour : null);
    this.ctx.highlight(target?.faces ?? [], [], target?.instance ? [target.instance] : []);
  }
}
