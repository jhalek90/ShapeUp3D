import type { Edge, MeshJSON } from '../core/Mesh';
import {
  DEFAULT_FILLET_SEGMENTS,
  edgesFromSelection,
  KIND_NAMES,
  SizeTooLargeError,
  sharpEdges,
  targetMesh,
  treatTargets,
  type EdgeTarget,
  type EdgeTreatmentKind,
  type EdgeTreatmentOptions,
} from '../solids/fillet';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import { formatLength, parseLength } from '../units/length';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

/** A computed preview: the changed meshes' JSON (null = the active mesh), or why it can't be done. */
type Preview = { meshes: [number | null, MeshJSON][]; edges: number } | { error: string };

/** What the tool will act on, with a key so a preview is only computed once. */
interface Pick {
  key: string;
  targets: EdgeTarget[];
}

/**
 * Fillet (K) and Chamfer (Shift+K): round or bevel edges of solids. Select edges, a
 * face (its edges) or a group (all its sharp edges) first and press Enter, or hover
 * an edge/face/group and click. Type the radius/distance (2, 2mm, 0.1") and, for a
 * fillet, the segments (8s), e.g. "2, 8s": with a selection that applies at once,
 * while hovering it changes the live preview. Typing right after applying redoes it
 * with the new value.
 */
export class EdgeTreatmentTool implements Tool {
  readonly id: string;
  readonly name: string;
  readonly shortcut: string;

  private ctx!: ToolContext;
  private api: ManifoldToplevel | null = null;
  private size = 2;
  private segments = DEFAULT_FILLET_SEGMENTS;
  private last: ToolPointerEvent | null = null;
  /** Targets from the selection when the tool started (applied with Enter or a click). */
  private preset: Pick | null = null;
  /** What the last refresh found under the cursor (picked against the model without the preview). */
  private hovered: Pick | null = null;
  private readonly cache = new Map<string, Preview>();
  private busy = false;
  /** The last applied pick, so typing a new value right after redoes it. */
  private previous: Pick | null = null;

  constructor(readonly kind: EdgeTreatmentKind) {
    this.id = kind;
    this.name = KIND_NAMES[kind];
    this.shortcut = kind === 'fillet' ? 'K' : 'Shift+K';
  }

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.cache.clear();
    this.previous = null;
    this.preset = this.pickFromSelection();
    loadManifold().then(
      (api) => {
        this.api = api;
        this.refresh();
      },
      () => (this.api = null),
    );
    this.refresh();
  }

  deactivate(): void {
    this.ctx.model.endPreview();
    this.ctx.highlight();
  }

  cancel(): void {
    this.ctx.model.endPreview();
    this.preset = null;
    this.hovered = null;
    this.previous = null;
    this.ctx.highlight();
    this.prompt();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    if (!this.preset) this.refresh();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0 || this.busy) return;
    this.last = e;
    // The view shows the preview, so pick against the model as it was.
    this.refresh();
    const pick = this.preset ?? this.hovered;
    if (pick) void this.commit(pick);
  }

  keyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Enter' && this.preset && !this.busy) {
      void this.commit(this.preset);
      return true;
    }
    return false;
  }

  enterMeasurement(text: string): void {
    let size = this.size;
    let segments = this.segments;
    for (const part of text.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
      const seg = /^(\d+)\s*s$/i.exec(part);
      if (seg) {
        segments = Number(seg[1]);
        continue;
      }
      const d = parseLength(part, this.ctx.format.unit);
      if (d === null || !(d > 0)) {
        this.ctx.setStatus(`Invalid value: "${part}". Type a ${this.sizeName()} (2, 2mm, 0.1") and/or segments (8s).`);
        return;
      }
      size = d;
    }
    if (!(segments >= 1 && segments <= 64)) {
      this.ctx.setStatus('Segments must be between 1 and 64.');
      return;
    }
    this.size = size;
    this.segments = segments;
    this.cache.clear();
    // Right after applying: redo it with the new value.
    const prev = this.previous;
    if (prev && !this.preset && this.ctx.model.undoName === this.name && !this.ctx.model.previewing) {
      this.ctx.model.undo();
      void this.commit(prev);
      return;
    }
    // With a selection, a typed value applies right away (type again to change it).
    if (this.preset) {
      void this.commit(this.preset);
      return;
    }
    this.refresh();
  }

  // ---- Preview ---------------------------------------------------------------------

  private options(): EdgeTreatmentOptions {
    return { kind: this.kind, size: this.size, segments: this.kind === 'fillet' ? this.segments : 1 };
  }

  private optionsKey(): string {
    return `${this.size}|${this.kind === 'fillet' ? this.segments : 1}`;
  }

  /** Shows the preview for the preset (or what's under the cursor). */
  private refresh(): void {
    if (!this.ctx || this.busy) return;
    const model = this.ctx.model;
    // Pick against the model as it was, not the preview.
    if (model.previewing) model.showPreview();
    const pick = this.preset ?? (this.last ? this.pickUnderCursor() : null);
    this.hovered = pick;
    if (!pick) {
      if (model.previewing) model.endPreview();
      this.ctx.highlight();
      this.prompt();
      return;
    }
    if (!this.api) {
      this.ctx.highlight([], this.pickEdges(pick));
      this.ctx.setStatus(`${this.name}: loading the solid modeling engine…`);
      return;
    }
    const key = `${pick.key}|${this.optionsKey()}`;
    let preview = this.cache.get(key);
    if (!preview) {
      if (!model.previewing) model.beginPreview();
      preview = this.compute(pick);
      this.cache.set(key, preview);
    }
    if ('error' in preview) {
      if (model.previewing) model.endPreview();
      this.ctx.highlight([], this.pickEdges(pick));
      this.ctx.setStatus(`${this.name}: ${preview.error}`);
      return;
    }
    this.ctx.highlight();
    if (!model.previewing) model.beginPreview();
    const meshes = preview.meshes;
    model.showPreview((_m, mdl) => {
      for (const [def, json] of meshes) targetMesh(mdl, { definitionId: def, edgeIds: [] }).load(json);
    }, { scope: 'all' });
    const n = preview.edges;
    const how = this.preset ? 'Enter or click to apply' : 'Click to apply';
    this.ctx.setStatus(`${this.name} ${n} edge${n === 1 ? '' : 's'}. ${how}; type a ${this.sizeName()}${this.kind === 'fillet' ? ' or segments (8s)' : ''}. Esc cancels.`);
    this.showValue();
  }

  /** Runs the operation on the base model and captures the result (the model is restored after). */
  private compute(pick: Pick): Preview {
    const model = this.ctx.model;
    let out: Preview = { error: 'Nothing to preview.' };
    const api = this.api!;
    model.showPreview((_m, mdl) => {
      try {
        const r = treatTargets(api, mdl, pick.targets, this.options());
        out = { meshes: pick.targets.map((t) => [t.definitionId, targetMesh(mdl, t).toJSON()]), edges: r.edges };
      } catch (err) {
        out = { error: this.message(err) };
      }
    }, { scope: 'all' });
    model.showPreview();
    return out;
  }

  private pickFromSelection(): Pick | null {
    const s = this.ctx.selection;
    const mesh = this.ctx.model.active;
    const targets: EdgeTarget[] = [];
    if (s.edges.length || s.faces.length) {
      const edges = edgesFromSelection(mesh, s.faces, s.edges);
      if (edges.length) targets.push({ definitionId: null, edgeIds: edges.map((e) => e.id).sort((a, b) => a - b) });
    }
    const defs = new Set(s.instances.map((i) => i.definition));
    for (const id of defs) {
      const def = this.ctx.model.definitions.get(id);
      if (def) targets.push({ definitionId: id, edgeIds: sharpEdges(def.mesh).map((e) => e.id) });
    }
    if (!targets.length) return null;
    return { key: `sel:${JSON.stringify(targets)}`, targets };
  }

  /** The edge under the cursor, else the face (its edges), else a group (all its sharp edges). */
  private pickUnderCursor(): Pick | null {
    const e = this.last;
    if (!e) return null;
    const hit = this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
    const mesh = this.ctx.model.active;
    if (hit?.edge) return { key: `e${hit.edge.id}`, targets: [{ definitionId: null, edgeIds: [hit.edge.id] }] };
    if (hit?.face) {
      const edges = edgesFromSelection(mesh, [hit.face], []);
      return { key: `f${hit.face.id}`, targets: [{ definitionId: null, edgeIds: edges.map((x) => x.id) }] };
    }
    if (hit?.instance !== undefined) {
      const inst = mesh.instances.get(hit.instance);
      const def = inst && this.ctx.model.definitions.get(inst.definition);
      if (def) return { key: `d${def.id}`, targets: [{ definitionId: def.id, edgeIds: sharpEdges(def.mesh).map((x) => x.id) }] };
    }
    return null;
  }

  private pickEdges(pick: Pick): Edge[] {
    const mesh = this.ctx.model.active;
    return pick.targets.filter((t) => t.definitionId === null).flatMap((t) => t.edgeIds.map((id) => mesh.edges.get(id)).filter((x): x is Edge => !!x));
  }

  // ---- Commit ------------------------------------------------------------------------

  private async commit(pick: Pick): Promise<void> {
    const model = this.ctx.model;
    model.endPreview();
    this.busy = true;
    try {
      if (!this.api) {
        this.ctx.setStatus(`${this.name}: loading the solid modeling engine…`);
        this.api = await loadManifold();
      }
      const api = this.api;
      const opts = this.options();
      const scope = pick.targets.some((t) => t.definitionId !== null) ? 'all' : undefined;
      const r = model.transact(this.name, (_m, mdl) => treatTargets(api, mdl, pick.targets, opts), { scope });
      this.previous = pick;
      this.preset = null;
      this.hovered = null;
      this.cache.clear();
      this.ctx.selection.clear();
      this.ctx.highlight();
      const what = this.kind === 'fillet' ? 'Rounded' : 'Bevelled';
      const vol = Math.abs(r.volumeChange);
      this.ctx.setStatus(
        `${what} ${r.edges} edge${r.edges === 1 ? '' : 's'} (${r.volumeChange < 0 ? 'removed' : 'added'} ${vol.toFixed(vol < 10 ? 2 : 0)} mm³). Type a new ${this.sizeName()} to change it.`,
      );
      this.showValue();
    } catch (err) {
      this.ctx.setStatus(`${this.name}: ${this.message(err)}`);
    } finally {
      this.busy = false;
    }
  }

  /** An error for the status bar, with the largest size that fits in the user's units. */
  private message(err: unknown): string {
    if (err instanceof SizeTooLargeError && err.maxSize > 0) {
      return err.message.replace(/about [\d.e+-]+ mm/, `about ${formatLength(err.maxSize, this.ctx.format)}`);
    }
    return (err as Error).message;
  }

  private sizeName(): string {
    return this.kind === 'fillet' ? 'radius' : 'distance';
  }

  private showValue(): void {
    const size = formatLength(this.size, this.ctx.format);
    this.ctx.setMeasurement(this.kind === 'fillet' ? 'Radius' : 'Distance', this.kind === 'fillet' ? `${size}, ${this.segments}s` : size);
  }

  private prompt(): void {
    const what = this.kind === 'fillet' ? 'round' : 'bevel';
    this.ctx.setStatus(
      `Hover an edge, a face (its edges) or a group (all sharp edges) and click to ${what} it, or select first and press Enter. Type a ${this.sizeName()}${this.kind === 'fillet' ? ' and segments (2, 8s)' : ''}.`,
    );
    this.showValue();
  }
}
