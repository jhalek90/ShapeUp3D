import type { Edge, Face } from '../core/Mesh';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import {
  addThread,
  COARSE_PITCH,
  DEFAULT_CLEARANCE,
  DEFAULT_SEGMENTS,
  describeThread,
  parseThreadSize,
  planThread,
  resolveWall,
  suggestNominal,
  threadLabel,
  type CylinderWall,
  type Hand,
  type ThreadOptions,
} from '../solids/thread';
import { formatLength, parseLength, type LengthUnit } from '../units/length';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

/** Thread settings, shared by the tool and the Thread Options dialog (kept for the session). */
export interface ThreadSettings {
  /** null = the preset matching the hole/boss. */
  size: { nominal: number; pitch: number } | null;
  hand: Hand;
  clearance: number;
  /** null = the whole depth. */
  length: number | null;
  chamfer: number;
  runout: number;
  segments: number;
}

export const threadSettings: ThreadSettings = {
  size: null,
  hand: 'right',
  clearance: DEFAULT_CLEARANCE,
  length: null,
  chamfer: 0,
  runout: 0,
  segments: DEFAULT_SEGMENTS,
};

/**
 * Reads what was typed in the Measurements box, e.g. "10x1.25, 0.15c, 12L, 0.5ch, lh":
 * a size (10 = M10 coarse, 10x1.25, M10x1.25, auto), clearance (…c), length (…L or full), lead-in
 * chamfer (…ch), runout (…ro), segments per turn (…s), hand (lh/rh). Returns the
 * changed settings, or an error message.
 */
export function parseThreadInput(text: string, unit: LengthUnit): Partial<ThreadSettings> | string {
  const out: Partial<ThreadSettings> = {};
  const len = (s: string, what: string): number | string => {
    const d = parseLength(s.trim(), unit);
    return d === null || d < 0 ? `"${s}" isn't a ${what}.` : d;
  };
  for (const part of text.split(/[,;]|\s+/).map((s) => s.trim()).filter(Boolean)) {
    const lower = part.toLowerCase();
    if (lower === 'lh' || lower === 'left') out.hand = 'left';
    else if (lower === 'rh' || lower === 'right') out.hand = 'right';
    else if (lower === 'auto') out.size = null;
    else if (lower === 'full' || lower === 'through') out.length = null;
    else if (/^\d+s$/.test(lower)) {
      const n = Number(lower.slice(0, -1));
      if (n < 12 || n > 96) return 'Segments per turn must be between 12 and 96.';
      out.segments = n;
    } else if (lower.endsWith('ch')) {
      const d = len(part.slice(0, -2), 'chamfer');
      if (typeof d === 'string') return d;
      out.chamfer = d;
    } else if (lower.endsWith('ro')) {
      const d = len(part.slice(0, -2), 'runout');
      if (typeof d === 'string') return d;
      out.runout = d;
    } else if (lower.endsWith('c') && !lower.startsWith('m')) {
      const d = len(part.slice(0, -1), 'clearance');
      if (typeof d === 'string') return d;
      out.clearance = d;
    } else if (lower.endsWith('l')) {
      const d = len(part.slice(0, -1), 'length');
      if (typeof d === 'string') return d;
      if (d === 0) return 'The length must be more than zero.';
      out.length = d;
    } else if (/^\d*\.?\d+$/.test(lower)) {
      // A bare number is a size with its coarse pitch (typing starts with a digit: "M" would pick Move).
      const s = parseThreadSize(`M${lower}`);
      if (typeof s === 'string' || s === null) return s ?? `"${part}" isn't a thread size.`;
      out.size = s;
    } else {
      const s = parseThreadSize(part);
      if (s === null) return `"${part}" isn't understood. Type a size (10, 10x1.25), clearance (0.2c), length (12L), chamfer (0.5ch), runout (1ro) or lh/rh.`;
      if (typeof s === 'string') return s;
      out.size = s;
    }
  }
  return out;
}

/** What the tool will thread. */
interface Pick {
  key: string;
  faceIds: number[];
  edgeIds: number[];
  wall: CylinderWall;
  end?: 'min' | 'max';
}

/**
 * Thread (J): cuts an ISO metric thread into a round hole, or forms one on a round
 * boss/rod. Select the hole's wall (or its rim edge) and press Enter, or hover a wall
 * face / rim edge and click. Type a size and options in the Measurements box
 * (8 = M8, 10x1.25, 0.15c, 12L, 0.5ch, lh); Tools → Thread Options… has the same as a form.
 * Typing right after applying redoes it with the new values.
 */
export class ThreadTool implements Tool {
  readonly id = 'thread';
  readonly name = 'Thread';
  readonly shortcut = 'J';

  private ctx!: ToolContext;
  private api: ManifoldToplevel | null = null;
  private preset: Pick | null = null;
  private hovered: Pick | null = null;
  private previous: Pick | null = null;
  private busy = false;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.previous = null;
    this.preset = this.pickFromSelection();
    loadManifold().then(
      (api) => (this.api = api),
      () => (this.api = null),
    );
    this.show(this.preset);
  }

  deactivate(): void {
    this.ctx.highlight();
  }

  cancel(): void {
    this.preset = null;
    this.hovered = null;
    this.previous = null;
    this.ctx.highlight();
    this.show(null);
  }

  pointerMove(e: ToolPointerEvent): void {
    if (this.preset || this.busy) return;
    const pick = this.pickUnderCursor(e);
    if (pick?.key === this.hovered?.key) return;
    this.hovered = pick;
    this.show(pick);
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0 || this.busy) return;
    const pick = this.preset ?? this.pickUnderCursor(e);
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
    const r = parseThreadInput(text, this.ctx.format.unit);
    if (typeof r === 'string') {
      this.ctx.setStatus(`Thread: ${r}`);
      return;
    }
    Object.assign(threadSettings, r);
    const prev = this.previous;
    if (prev && !this.preset && this.ctx.model.undoName?.startsWith('Thread ') && !this.ctx.model.previewing) {
      // Right after applying: redo it with the new values.
      this.ctx.model.undo();
      const again = this.repick(prev);
      if (again) {
        void this.commit(again);
        return;
      }
    }
    if (this.preset) {
      void this.commit(this.preset);
      return;
    }
    this.show(this.hovered);
  }

  /** Opens the options for the current pick (used by the menu after the dialog). */
  refresh(): void {
    if (this.ctx) this.show(this.preset ?? this.hovered);
  }

  // ---- Picking -------------------------------------------------------------------------

  private make(faces: Face[], edges: Edge[], key: string): Pick | null {
    try {
      const r = resolveWall(this.ctx.model.active, faces, edges);
      return { key, faceIds: faces.map((f) => f.id), edgeIds: edges.map((e) => e.id), wall: r.wall, end: r.end };
    } catch {
      return null;
    }
  }

  private pickFromSelection(): Pick | null {
    const s = this.ctx.selection;
    if (!s.faces.length && !s.edges.length) return null;
    return this.make([...s.faces], [...s.edges], 'sel');
  }

  private pickUnderCursor(e: ToolPointerEvent): Pick | null {
    const hit = this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
    if (hit?.edge) {
      const p = this.make([], [hit.edge], `e${hit.edge.id}`);
      if (p) return p;
    }
    if (hit?.face) return this.make([hit.face], [], `f${hit.face.id}`);
    return null;
  }

  /** The same pick on the model as it is now (after an undo the faces are new objects). */
  private repick(p: Pick): Pick | null {
    const m = this.ctx.model.active;
    const faces = p.faceIds.map((id) => m.faces.get(id)).filter((f): f is Face => !!f);
    const edges = p.edgeIds.map((id) => m.edges.get(id)).filter((e): e is Edge => !!e);
    return this.make(faces, edges, p.key);
  }

  // ---- Options and status --------------------------------------------------------------

  private options(pick: Pick): ThreadOptions {
    const s = threadSettings;
    const nominal = s.size?.nominal ?? suggestNominal(pick.wall);
    const pitch = s.size?.pitch ?? COARSE_PITCH[nominal]!;
    return {
      nominal,
      pitch,
      hand: s.hand,
      clearance: s.clearance,
      length: s.length ?? undefined,
      start: pick.end,
      chamferStart: s.chamfer,
      chamferEnd: 0,
      runout: s.runout,
      segments: s.segments,
    };
  }

  private show(pick: Pick | null): void {
    if (!pick) {
      this.ctx.highlight();
      this.ctx.setStatus(
        'Hover the wall or rim edge of a round hole (or boss) and click to thread it, or select it first and press Enter. Type 8 (M8), 10x1.25, 0.2c (clearance), 12L, 0.5ch, lh. Tools → Thread Options… for all settings.',
      );
      this.showValue(null);
      return;
    }
    const faces = pick.wall.faces.filter((f) => this.ctx.model.active.faces.has(f.id));
    this.ctx.highlight(faces);
    const o = this.options(pick);
    const what = pick.wall.kind === 'internal' ? `Hole Ø${this.len(2 * pick.wall.radius)}` : `Boss Ø${this.len(2 * pick.wall.radius)}`;
    try {
      const p = planThread(pick.wall, o);
      const how = this.preset ? 'Enter or click' : 'Click';
      this.ctx.setStatus(
        `${what} × ${this.len(pick.wall.tMax - pick.wall.tMin)} → ${p.label} ${pick.wall.kind}${o.hand === 'left' ? ' left-hand' : ''}, ${this.len(p.length)} long: ` +
          `major ${this.len(p.major)}, minor ${this.len(p.minor)} (incl. ${this.len(p.clearance)} clearance). ${how} to cut; type a size or options.`,
      );
      this.showValue(p.label);
    } catch (err) {
      this.ctx.setStatus(`Thread: ${(err as Error).message}`);
      this.showValue(threadLabel(o.nominal, o.pitch));
    }
  }

  private showValue(label: string | null): void {
    const s = threadSettings;
    const parts = [label ?? (s.size ? threadLabel(s.size.nominal, s.size.pitch) : 'auto'), `${this.len(s.clearance)}c`];
    if (s.length !== null) parts.push(`${this.len(s.length)}L`);
    if (s.chamfer > 0) parts.push(`${this.len(s.chamfer)}ch`);
    if (s.hand === 'left') parts.push('lh');
    this.ctx.setMeasurement('Thread', parts.join(', '));
  }

  private len(mm: number): string {
    return formatLength(mm, this.ctx.format);
  }

  // ---- Commit --------------------------------------------------------------------------

  private async commit(pick: Pick): Promise<void> {
    this.busy = true;
    try {
      if (!this.api) {
        this.ctx.setStatus('Thread: loading the solid modeling engine…');
        this.api = await loadManifold();
      }
      const api = this.api;
      const opts = this.options(pick);
      const label = threadLabel(opts.nominal, opts.pitch);
      const keyFaces = pick.faceIds;
      const keyEdges = pick.edgeIds;
      const r = this.ctx.model.transact(`Thread ${label}`, (m) => {
        // Pick again on the mesh being changed (ids are stable within the transaction).
        const faces = keyFaces.map((id) => m.faces.get(id)).filter((f): f is Face => !!f);
        const edges = keyEdges.map((id) => m.edges.get(id)).filter((e): e is Edge => !!e);
        const wall = faces.length || edges.length ? resolveWall(m, faces, edges).wall : pick.wall;
        return addThread(api, m, wall, opts);
      });
      this.previous = pick;
      this.preset = null;
      this.hovered = null;
      this.ctx.selection.clear();
      this.ctx.highlight();
      const vol = Math.abs(r.volumeChange);
      this.ctx.setStatus(
        `${describeThread(r)} (${r.volumeChange < 0 ? 'removed' : 'added'} ${vol.toFixed(vol < 10 ? 2 : 0)} mm³, ${r.triangles} triangles). Type new values to change it.`,
      );
      this.showValue(r.label);
    } catch (err) {
      this.ctx.setStatus(`Thread: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }
}
