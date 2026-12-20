import { chainFrom, DEFAULT_REVOLVE_SEGMENTS } from '../core/followme';
import { Vec3 } from '../core/math';
import type { Edge, Face, MeshJSON } from '../core/Mesh';
import { loadManifold, type ManifoldToplevel } from '../solids/manifold';
import { followMe, type FollowMeMode, type FollowMePath, type FollowMeResult } from '../solids/sweep';
import { parseAngle } from '../units/angle';
import type { Overlay } from '../viewport/Overlay';
import { CtrlTap } from './locks';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

const MODES: FollowMeMode[] = ['auto', 'add', 'cut'];
const MODE_NAMES: Record<FollowMeMode, string> = { auto: 'Auto', add: 'Add', cut: 'Cut' };
const ACTIONS: Record<FollowMeResult['action'], string> = {
  added: 'Makes a new solid',
  merged: 'Merges into the solid',
  cut: 'Cuts into the solid',
};

/** A candidate path under the cursor, with a key so previews are only computed once per candidate. */
interface Candidate {
  key: string;
  path: FollowMePath;
  /** Shown while hovering (the axis line of a revolve). */
  axis?: [Vec3, Vec3];
}

/** A computed preview: the active mesh after the operation, or why it can't be done. */
type Preview = { mesh: MeshJSON; action: FollowMeResult['action'] } | { error: string };

/**
 * Follow Me (W): click the profile face, then the path: an edge (its whole circle,
 * arc or chain of loose edges is used), Alt+click a face to follow its outline, or
 * Shift+click a straight edge to revolve around it (type an angle, e.g. 90, and
 * segments, e.g. 12s). Or select the path first (edges, or a face for its outline),
 * then click the profile. The result shows live while hovering. Ctrl (tap) switches
 * Auto / Add / Cut.
 */
export class FollowMeTool implements Tool {
  readonly id = 'followme';
  readonly name = 'Follow Me';
  readonly shortcut = 'W';

  private ctx!: ToolContext;
  private api: ManifoldToplevel | null = null;
  /** The profile face once picked (path-second workflow). */
  private profileId: number | null = null;
  /** A path chosen before the profile (from the selection). */
  private presetPath: Candidate | null = null;
  private mode: FollowMeMode = 'auto';
  private revolve = { degrees: 360, segments: DEFAULT_REVOLVE_SEGMENTS };
  private readonly ctrl = new CtrlTap();
  private last: ToolPointerEvent | null = null;
  private alt = false;
  private shift = false;
  private hovered: { faceId: number; candidate: Candidate } | null = null;
  private readonly cache = new Map<string, Preview>();
  private busy = false;
  /** The last committed sweep, so typing an angle/segments right after a revolve redoes it. */
  private previous: { faceId: number; candidate: Candidate } | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    // Merging and cutting need the solid kernel; start loading it now so the first preview has it.
    loadManifold().then(
      (api) => (this.api = api),
      () => (this.api = null),
    );
    this.reset();
    this.presetPath = this.pathFromSelection();
    this.prompt();
  }

  deactivate(): void {
    this.ctx.model.endPreview();
    this.ctx.highlight();
  }

  cancel(): void {
    this.ctx.model.endPreview();
    this.reset();
    this.presetPath = null;
    this.prompt();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.last = e;
    this.alt = e.altKey;
    this.shift = e.shiftKey;
    this.hover();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0 || this.busy) return;
    this.last = e;
    this.alt = e.altKey;
    this.shift = e.shiftKey;
    this.hover();
    if (this.profileId === null && !this.presetPath) {
      // Step 1: the profile.
      const face = this.pickFace();
      if (!face) return;
      this.profileId = face.id;
      this.ctx.highlight([face]);
      this.prompt();
      return;
    }
    const h = this.hovered;
    if (!h) return;
    void this.commit(h.faceId, h.candidate);
  }

  keyDown(e: KeyboardEvent): boolean {
    this.ctrl.keyDown(e);
    if (e.key === 'Alt' || e.key === 'Shift') {
      this.alt = e.key === 'Alt' ? true : this.alt;
      this.shift = e.key === 'Shift' ? true : this.shift;
      this.hover();
      if (e.key === 'Alt') e.preventDefault(); // keep the browser's menu from taking focus
      return e.key === 'Alt';
    }
    return false;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (e.key === 'Alt' || e.key === 'Shift') {
      if (e.key === 'Alt') this.alt = false;
      else this.shift = false;
      this.hover();
      if (e.key === 'Alt') e.preventDefault();
      return e.key === 'Alt';
    }
    if (!this.ctrl.keyUp(e)) return false;
    this.mode = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]!;
    this.cache.clear();
    this.hover();
    this.prompt();
    return true;
  }

  enterMeasurement(text: string): void {
    let degrees = this.revolve.degrees;
    let segments = this.revolve.segments;
    for (const part of text.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
      const seg = /^(\d+)\s*s$/i.exec(part);
      if (seg) {
        segments = Number(seg[1]);
        continue;
      }
      const a = parseAngle(part);
      if (a === null) {
        this.ctx.setStatus(`Invalid value: "${part}". Type an angle (90) and/or segments (12s).`);
        return;
      }
      degrees = Math.round(((a * 180) / Math.PI) * 1000) / 1000;
    }
    if (!(segments >= 3 && segments <= 360)) {
      this.ctx.setStatus('Segments must be between 3 and 360.');
      return;
    }
    if (!(Math.abs(degrees) >= 1 && Math.abs(degrees) <= 360)) {
      this.ctx.setStatus('The revolve angle must be between 1° and 360°.');
      return;
    }
    this.revolve = { degrees, segments };
    this.cache.clear();
    this.ctx.setMeasurement('Angle', `${degrees}°, ${segments}s`);
    // Right after a revolve: redo it with the new values.
    const prev = this.previous;
    if (prev && prev.candidate.path.kind === 'axis' && this.ctx.model.undoName === 'Follow Me' && !this.ctx.model.previewing) {
      this.ctx.model.undo();
      void this.commit(prev.faceId, this.axisCandidate(prev.candidate.path.point, prev.candidate.path.dir));
      return;
    }
    this.hover();
    this.prompt();
  }

  draw(o: Overlay): void {
    const axis = this.hovered?.candidate.axis;
    if (axis) o.line(axis[0], axis[1], { color: '#2b6cd8', width: 2, dash: [6, 4] });
  }

  // ---- Hover and preview --------------------------------------------------------

  private hover(): void {
    const e = this.last;
    if (!e || !this.ctx || this.busy) return;
    const model = this.ctx.model;
    // Pick against the model as it was, not the preview.
    if (model.previewing) model.showPreview();
    let faceId: number | null = null;
    let candidate: Candidate | null = null;
    if (this.presetPath && this.profileId === null) {
      const face = this.pickFace();
      if (face) {
        faceId = face.id;
        candidate = this.presetPath;
      }
    } else if (this.profileId !== null) {
      faceId = this.profileId;
      candidate = this.candidateUnderCursor();
    } else {
      const face = this.pickFace();
      this.ctx.highlight(face ? [face] : []);
      return;
    }
    if (faceId === null || !candidate) {
      this.hovered = null;
      if (model.previewing) model.endPreview();
      const profile = this.profileId !== null ? model.active.faces.get(this.profileId) : undefined;
      this.ctx.highlight(profile ? [profile] : []);
      this.prompt();
      return;
    }
    this.hovered = { faceId, candidate };
    const key = `${faceId}|${candidate.key}|${this.mode}`;
    let preview = this.cache.get(key);
    if (!preview) {
      if (!model.previewing) model.beginPreview();
      preview = this.compute(faceId, candidate);
      // Without the kernel yet, a merge can't be previewed; don't remember that.
      if (!('error' in preview) || this.api) this.cache.set(key, preview);
    }
    if ('error' in preview) {
      if (model.previewing) model.endPreview();
      const profile = model.active.faces.get(faceId);
      this.ctx.highlight(profile ? [profile] : [], this.pathEdges(candidate.path));
      this.ctx.setStatus(this.api ? preview.error : `${preview.error} (The solid modeling engine is still loading.)`);
      return;
    }
    this.ctx.highlight();
    if (!model.previewing) model.beginPreview();
    const json = preview.mesh;
    model.showPreview((m) => m.load(json));
    this.ctx.setStatus(`${ACTIONS[preview.action]}. Click to confirm. Mode: ${MODE_NAMES[this.mode]} (Ctrl).`);
  }

  /** Runs the operation on the base model and captures the result (the model is restored after). */
  private compute(faceId: number, candidate: Candidate): Preview {
    const model = this.ctx.model;
    let out: Preview = { error: 'Nothing to preview.' };
    model.showPreview((m) => {
      try {
        const r = followMe(this.api, m, faceId, candidate.path, this.mode);
        out = { mesh: m.toJSON(), action: r.action };
      } catch (err) {
        out = { error: (err as Error).message };
      }
    });
    model.showPreview();
    return out;
  }

  private candidateUnderCursor(): Candidate | null {
    const e = this.last!;
    const q = { x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) };
    const profile = this.profileId !== null ? this.ctx.model.active.faces.get(this.profileId) : undefined;
    if (!profile) return null;
    if (this.alt) {
      const hit = this.ctx.inference.pick(q, 'face');
      if (!hit?.face || hit.face === profile) return null;
      return { key: `f${hit.face.id}`, path: { kind: 'face', faceId: hit.face.id } };
    }
    const hit = this.ctx.inference.pick(q, 'edge');
    if (!hit?.edge) return null;
    const own = new Set(this.ctx.model.active.faceEdges(profile));
    if (own.has(hit.edge)) return null;
    if (this.shift) return this.axisCandidate(hit.edge.v0.pos, hit.edge.v1.pos.sub(hit.edge.v0.pos));
    const chain = chainFrom(this.ctx.model.active, hit.edge, own);
    const ids = chain.map((x) => x.id).sort((a, b) => a - b);
    return { key: `e${ids.join(',')}`, path: { kind: 'edges', edgeIds: ids } };
  }

  private axisCandidate(point: Vec3, dir: Vec3): Candidate {
    const { degrees, segments } = this.revolve;
    const d = dir.normalize();
    const len = Math.max(dir.length(), 10);
    return {
      key: `a${point}|${d}|${degrees}|${segments}`,
      path: { kind: 'axis', point, dir: d, angle: (degrees * Math.PI) / 180, segments },
      axis: [point.addScaled(d, -len), point.addScaled(d, 2 * len)],
    };
  }

  private pathFromSelection(): Candidate | null {
    const s = this.ctx.selection;
    const edges = s.edges;
    if (edges.length) {
      const ids = edges.map((x) => x.id).sort((a, b) => a - b);
      return { key: `e${ids.join(',')}`, path: { kind: 'edges', edgeIds: ids } };
    }
    if (s.faces.length === 1 && s.instances.length === 0) return { key: `f${s.faces[0]!.id}`, path: { kind: 'face', faceId: s.faces[0]!.id } };
    return null;
  }

  private pathEdges(path: FollowMePath): Edge[] {
    const mesh = this.ctx.model.active;
    if (path.kind === 'edges') return path.edgeIds.map((id) => mesh.edges.get(id)).filter((x): x is Edge => !!x);
    if (path.kind === 'face') {
      const f = mesh.faces.get(path.faceId);
      return f ? mesh.faceEdges(f) : [];
    }
    return [];
  }

  private pickFace(): Face | null {
    const e = this.last;
    if (!e) return null;
    return this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) }, 'face')?.face ?? null;
  }

  // ---- Commit -------------------------------------------------------------------

  private async commit(faceId: number, candidate: Candidate): Promise<void> {
    const model = this.ctx.model;
    model.endPreview();
    this.busy = true;
    try {
      if (!this.api) {
        this.ctx.setStatus('Follow Me: loading the solid modeling engine…');
        try {
          this.api = await loadManifold();
        } catch {
          this.api = null; // plain sweeps still work without it
        }
      }
      const api = this.api;
      const mode = this.mode;
      const r = model.transact('Follow Me', (m) => followMe(api, m, faceId, candidate.path, mode));
      this.previous = { faceId, candidate };
      const verb = r.action === 'added' ? 'Made a new solid' : r.action === 'merged' ? 'Merged the sweep into the solid' : 'Cut the sweep out of the solid';
      const extra = candidate.path.kind === 'axis' ? ' Type an angle (180) or segments (12s) to change it.' : '';
      this.ctx.selection.clear();
      this.reset();
      this.presetPath = null;
      this.prompt();
      this.ctx.setStatus(`Follow Me: ${verb}.${extra}`);
    } catch (err) {
      this.ctx.setStatus(`Follow Me: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private reset(): void {
    this.profileId = null;
    this.hovered = null;
    this.cache.clear();
    this.ctx.highlight();
  }

  private prompt(): void {
    const mode = `Mode: ${MODE_NAMES[this.mode]} (Ctrl).`;
    if (this.presetPath && this.profileId === null) this.ctx.setStatus(`Click the profile face to sweep along the selected path. ${mode}`);
    else if (this.profileId === null) this.ctx.setStatus('Click the profile face (or select the path first, then pick the tool).');
    else this.ctx.setStatus(`Click the path edge. Alt+click a face: its outline. Shift+click an edge: revolve around it. ${mode}`);
    this.ctx.setMeasurement('Angle', `${this.revolve.degrees}°, ${this.revolve.segments}s`);
  }
}
