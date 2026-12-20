import { Mesh, type Face } from '../core/Mesh';
import { offsetFaces, surfaceFaces } from '../core/offsetFaces';
import { formatLength, parseLength } from '../units/length';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

/**
 * Offset Faces (Print menu): moves faces along their normals by a typed distance
 * to tune a printed fit. Hover a face (a curved surface such as a bore is taken
 * whole) and click, or select faces first and press Enter. Positive moves faces out
 * of the part (adds material, so a hole gets tighter); negative moves them in (a
 * hole gets looser). Typing right after applying redoes it with the new distance.
 */
export class OffsetFacesTool implements Tool {
  readonly id = 'offsetfaces';
  readonly name = 'Offset Faces';

  private ctx!: ToolContext;
  private distance = -0.15;
  private last: ToolPointerEvent | null = null;
  /** Face ids from the selection when the tool started. */
  private preset: number[] | null = null;
  private hovered: number[] | null = null;
  /** The last applied faces (ids after applying: offsetting keeps face ids). */
  private previous: number[] | null = null;
  private error: string | null = null;

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    ctx.setCursor('crosshair');
    this.previous = null;
    const faces = ctx.selection.faces;
    this.preset = faces.length ? ids(surfaceFaces(ctx.model.active, faces)) : null;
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
    if (e.button !== 0) return;
    this.last = e;
    this.refresh();
    const pick = this.preset ?? this.hovered;
    if (pick) this.commit(pick);
  }

  keyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Enter' && this.preset) {
      this.commit(this.preset);
      return true;
    }
    return false;
  }

  enterMeasurement(text: string): void {
    const d = parseLength(text, this.ctx.format.unit);
    if (d === null || d === 0) {
      this.ctx.setStatus(`Invalid distance: "${text}". Type e.g. -0.15 (into the part, a hole gets looser) or 0.2 (out of it).`);
      return;
    }
    this.distance = d;
    const prev = this.previous;
    if (prev && !this.preset && this.ctx.model.undoName === this.name && !this.ctx.model.previewing) {
      this.ctx.model.undo();
      this.commit(prev);
      return;
    }
    if (this.preset) {
      this.commit(this.preset);
      return;
    }
    this.refresh();
  }

  private faces(faceIds: number[]): Face[] {
    const mesh = this.ctx.model.active;
    return faceIds.map((id) => mesh.faces.get(id)).filter((f): f is Face => !!f);
  }

  /** Previews the offset of the preset (or the surface under the cursor). */
  private refresh(): void {
    if (!this.ctx) return;
    const model = this.ctx.model;
    if (model.previewing) model.showPreview(); // pick against the model as it was
    let pick = this.preset;
    if (!pick && this.last) {
      const e = this.last;
      const hit = this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) }, 'face');
      pick = hit?.face ? ids(surfaceFaces(model.active, [hit.face])) : null;
    }
    this.hovered = pick;
    if (!pick) {
      model.endPreview();
      this.ctx.highlight();
      this.prompt();
      return;
    }
    const faces = this.faces(pick);
    // Try it on a copy first, so a refusal shows its reason and leaves the view alone.
    this.error = null;
    try {
      const copy = new Mesh();
      copy.load(model.active.toJSON());
      offsetFaces(copy, faces.map((f) => copy.faces.get(f.id)!), this.distance);
    } catch (err) {
      this.error = (err as Error).message;
    }
    if (this.error) {
      model.endPreview();
      this.ctx.highlight(faces);
      this.ctx.setStatus(`${this.name}: ${this.error}`);
      this.showValue();
      return;
    }
    this.ctx.highlight();
    model.beginPreview();
    model.showPreview((m) => offsetFaces(m, pick.map((id) => m.faces.get(id)!), this.distance));
    const how = this.preset ? 'Enter or click to apply' : 'Click to apply';
    this.ctx.setStatus(`${this.name}: ${faces.length} face${faces.length === 1 ? '' : 's'} by ${formatLength(this.distance, this.ctx.format)}. ${how}; type a distance (negative widens a hole). Esc cancels.`);
    this.showValue();
  }

  private commit(pick: number[]): void {
    const model = this.ctx.model;
    model.endPreview();
    const faces = this.faces(pick);
    try {
      const r = model.transact(this.name, (m) => offsetFaces(m, faces, this.distance));
      this.previous = pick;
      this.preset = null;
      this.hovered = null;
      this.ctx.selection.clear();
      this.ctx.highlight();
      const vol = Math.abs(r.volumeChange);
      this.ctx.setStatus(
        `Moved ${r.faces} face${r.faces === 1 ? '' : 's'} by ${formatLength(this.distance, this.ctx.format)} (${r.volumeChange < 0 ? 'removed' : 'added'} ${vol.toFixed(vol < 10 ? 2 : 0)} mm³). Type a new distance to change it.`,
      );
      this.showValue();
    } catch (err) {
      this.ctx.setStatus(`${this.name}: ${(err as Error).message}`);
    }
  }

  private showValue(): void {
    this.ctx.setMeasurement('Distance', formatLength(this.distance, this.ctx.format));
  }

  private prompt(): void {
    this.ctx.setStatus('Hover a face (a curved surface is taken whole) and click to move it along its normal, or select faces and press Enter. Type a distance: -0.15 widens a hole.');
    this.showValue();
  }
}

function ids(faces: Face[]): number[] {
  return faces.map((f) => f.id).sort((a, b) => a - b);
}
