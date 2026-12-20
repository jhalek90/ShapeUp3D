import * as THREE from 'three';
import { Vec3 } from '../core/math';
import type { Instance } from '../core/Mesh';
import type { Model } from '../core/Model';
import {
  AXIS_DIRECTIONS,
  DEFAULT_OVERHANG_ANGLE,
  DEFAULT_WALL_THRESHOLD,
  overhangs,
  rankOrientations,
  WALL_PRESETS,
  wallThickness,
} from '../core/printChecks';
import { modelTriangles } from '../core/solid';
import type { Triangle } from '../core/stl';
import { loadManifold } from '../solids/manifold';
import { offsetSolid, shellSolid } from '../solids/printOffset';
import { selectRow, showDialog } from '../ui/Dialog';
import { formatLength, MM_PER_UNIT, parseLength, type LengthFormat } from '../units/length';
import type { CameraController } from '../viewport/CameraController';
import type { PrintOverlay } from '../viewport/PrintOverlay';
import type { Selection } from './Selection';

/** Where the thinnest wall was measured, drawn as a line until the model changes. */
export const WALL_MARK = '#c026d3';

type Direction = 'z' | '-z' | 'x' | '-x' | 'y' | '-y' | 'face';
const DIRECTIONS: { value: Direction; label: string; up?: Vec3 }[] = [
  { value: 'z', label: '+Z up (as modelled)', up: AXIS_DIRECTIONS[0]!.up },
  { value: '-z', label: '−Z up (upside down)', up: AXIS_DIRECTIONS[1]!.up },
  { value: 'x', label: '+X up', up: AXIS_DIRECTIONS[2]!.up },
  { value: '-x', label: '−X up', up: AXIS_DIRECTIONS[3]!.up },
  { value: 'y', label: '+Y up', up: AXIS_DIRECTIONS[4]!.up },
  { value: '-y', label: '−Y up', up: AXIS_DIRECTIONS[5]!.up },
  { value: 'face', label: 'Selected face down on the bed' },
];

/**
 * The Print menu's helpers: Offset Solid and Shell (new groups through the
 * Manifold kernel, one undo step each) and the wall-thickness and overhang checks,
 * whose coloured overlays stay until the model changes. Nothing is saved in the
 * document: the settings below last for the session only.
 */
export class PrintController {
  /** World-space segments for the 2D overlay (the thinnest wall). */
  marks: [Vec3, Vec3, string][] = [];
  private offsetDistance = 0.2;
  private keepOriginal = false;
  private wall = 2;
  private drainHole = 0;
  private wallThreshold = DEFAULT_WALL_THRESHOLD;
  private direction: Direction = 'z';
  private overhangAngle = DEFAULT_OVERHANG_ANGLE;
  private busy = false;

  constructor(
    private readonly model: Model,
    private readonly selection: Selection,
    private readonly format: LengthFormat,
    private readonly camera: CameraController,
    private readonly overlay: PrintOverlay,
    private readonly status: (text: string) => void,
  ) {
    // Results only describe the model they were made from.
    model.onChange(() => {
      if (model.previewing) return;
      if (this.marks.length || this.overlay.visible) this.clear();
    });
  }

  clear(): void {
    this.marks = [];
    this.overlay.clear();
  }

  // ---- Offset Solid / Shell ---------------------------------------------------------

  async offsetSolid(): Promise<void> {
    const inst = this.oneBody('Offset Solid');
    if (!inst) return;
    const body = document.createElement('div');
    const dist = this.inputRow(body, 'Distance', formatLength(this.offsetDistance, this.format), '0.2 grows the part (holes get tighter); -0.2 shrinks it (holes get looser).');
    const keep = this.checkRow(body, 'Keep the original', this.keepOriginal);
    this.note(body, 'Every surface moves by the distance; outside edges and corners grown outward come out slightly rounded. Big parts (thousands of faces) can take a while.');
    const ok = await showDialog('Offset Solid', body, [
      { label: 'Cancel', value: false },
      { label: 'Offset', value: true, primary: true },
    ]);
    if (!ok) return;
    const d = parseLength(dist.value, this.format.unit);
    if (d === null || d === 0) {
      this.status(`Offset Solid: "${dist.value}" isn't a distance. Type e.g. 0.2 or -0.2.`);
      return;
    }
    this.offsetDistance = d;
    this.keepOriginal = keep.checked;
    await this.runSolid('Offset Solid', inst, (api, model, mesh, i) => {
      const r = offsetSolid(api, model, mesh, i, d, { keepOriginal: this.keepOriginal });
      return { instance: r.instance, text: `${d > 0 ? 'Grew' : 'Shrank'} ${this.name(i)} by ${formatLength(Math.abs(d), this.format)}: ${cm3(r.before)} → ${cm3(r.volume)}` };
    });
  }

  async shell(): Promise<void> {
    const inst = this.oneBody('Shell');
    if (!inst) return;
    const body = document.createElement('div');
    const wall = this.inputRow(body, 'Wall thickness', formatLength(this.wall, this.format));
    const hole = this.inputRow(body, 'Drain hole Ø', this.drainHole > 0 ? formatLength(this.drainHole, this.format) : '0', '0 = none. Goes straight down through the bottom wall, below the middle of the void.');
    const keep = this.checkRow(body, 'Keep the original', this.keepOriginal);
    this.note(body, 'Hollows the part, leaving a closed void: for parts printed without infill (resin, vase-like prints). Resin or powder stays trapped without a drain hole.');
    const ok = await showDialog('Shell / Hollow', body, [
      { label: 'Cancel', value: false },
      { label: 'Hollow', value: true, primary: true },
    ]);
    if (!ok) return;
    const w = parseLength(wall.value, this.format.unit);
    const h = hole.value.trim() === '' ? 0 : parseLength(hole.value, this.format.unit);
    if (w === null || !(w > 0)) {
      this.status(`Shell: "${wall.value}" isn't a wall thickness. Type e.g. 2.`);
      return;
    }
    if (h === null || h < 0) {
      this.status(`Shell: "${hole.value}" isn't a hole diameter. Type 0 for none, or e.g. 3.`);
      return;
    }
    this.wall = w;
    this.drainHole = h;
    this.keepOriginal = keep.checked;
    await this.runSolid('Shell', inst, (api, model, mesh, i) => {
      const r = shellSolid(api, model, mesh, i, w, { drainHole: h, keepOriginal: this.keepOriginal });
      const drained = h > 0 ? `, ${formatLength(h, this.format)} drain hole` : ', no drain hole';
      return { instance: r.instance, text: `Hollowed ${this.name(i)} with ${formatLength(w, this.format)} walls${drained}: ${cm3(r.before)} → ${cm3(r.volume)}` };
    });
  }

  private async runSolid(
    name: string,
    inst: Instance,
    fn: (api: Awaited<ReturnType<typeof loadManifold>>, model: Model, mesh: Model['active'], inst: Instance) => { instance: Instance; text: string },
  ): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const id = inst.id;
    try {
      this.status(`${name}: loading the solid modeling engine…`);
      const api = await loadManifold();
      const target = this.model.active.instances.get(id);
      if (!target) {
        this.status(`${name} cancelled: the group changed while it was loading.`);
        return;
      }
      this.status(`${name}: working…`);
      await new Promise((r) => setTimeout(r, 30)); // let the status paint
      const t0 = performance.now();
      const r = this.model.transact(name, (mesh, model) => fn(api, model, mesh, target), { scope: 'all' });
      this.selection.set([r.instance]);
      this.status(`${r.text} (${((performance.now() - t0) / 1000).toFixed(1)} s).${this.keepOriginal ? ' Original kept.' : ''}`);
    } catch (err) {
      this.status(`${name}: ${(err as Error).message} Nothing was changed.`);
    } finally {
      this.busy = false;
    }
  }

  // ---- Wall thickness ----------------------------------------------------------------

  async wallCheck(): Promise<void> {
    const target = this.targetTriangles('Wall thickness check');
    if (!target) return;
    const body = document.createElement('div');
    const preset = selectRow(
      'Preset',
      [...WALL_PRESETS.map((p) => ({ value: String(p.value), label: p.label })), { value: 'custom', label: 'Custom' }],
      WALL_PRESETS.some((p) => p.value === this.wallThreshold) ? String(this.wallThreshold) : 'custom',
    );
    body.append(preset.row);
    const input = this.inputRow(body, 'Flag walls under', formatLength(this.wallThreshold, this.format));
    preset.select.addEventListener('change', () => {
      if (preset.select.value !== 'custom') input.value = formatLength(Number(preset.select.value), this.format);
    });
    this.note(body, `Checks ${target.label}. Thin areas turn red until the model changes.`);
    const ok = await showDialog('Wall thickness check', body, [
      { label: 'Cancel', value: false },
      { label: 'Check', value: true, primary: true },
    ]);
    if (!ok) return;
    const t = parseLength(input.value, this.format.unit);
    if (t === null || !(t > 0)) {
      this.status(`Wall thickness check: "${input.value}" isn't a thickness. Type e.g. 1.2.`);
      return;
    }
    this.wallThreshold = t;
    this.status('Checking wall thickness…');
    await new Promise((r) => setTimeout(r, 30));
    const r = wallThickness(target.triangles, t);
    this.overlay.set('wall', r.thin.map((x) => x.tri));
    this.marks = r.from && r.to ? [[r.from, r.to, WALL_MARK]] : [];
    const f = (mm: number) => formatLength(mm, this.format);
    const where = r.from ? ` at ${this.point(r.from)}` : '';
    const thinnest = Number.isFinite(r.thinnest) ? `Thinnest wall ${f(r.thinnest)}${where}.` : 'No wall could be measured (is it a closed solid?).';
    const pct = r.totalArea > 0 ? (100 * r.thinArea) / r.totalArea : 0;
    const thin = r.thin.length ? `${area(r.thinArea)} (${pct.toFixed(pct < 1 ? 1 : 0)}% of the surface) is under ${f(t)}, shown red.` : `Nothing under ${f(t)}.`;
    const timing = `${r.samples.toLocaleString()} samples on ${target.triangles.length.toLocaleString()} triangles in ${(r.ms / 1000).toFixed(2)} s.`;
    this.status(`${thinnest} ${thin}`);
    const report = document.createElement('div');
    for (const line of [thinnest, thin, timing]) this.note(report, line, line === timing);
    const action = await showDialog('Wall thickness', report, [
      ...(r.from ? [{ label: 'Zoom to thinnest', value: 'zoom' as const }] : []),
      { label: 'Close', value: null, primary: true },
    ]);
    if (action === 'zoom' && r.from && r.to) this.zoomTo(r.from.add(r.to).scale(0.5), Math.max(5, r.thinnest * 4));
  }

  // ---- Overhangs --------------------------------------------------------------------

  async overhangCheck(): Promise<void> {
    const target = this.targetTriangles('Overhang check');
    if (!target) return;
    const face = this.selection.faces[0];
    const body = document.createElement('div');
    const options = DIRECTIONS.filter((d) => d.value !== 'face' || face);
    const dir = selectRow('Print direction', options, options.some((o) => o.value === this.direction) ? this.direction : 'z');
    body.append(dir.row);
    const angle = this.inputRow(body, 'Overhang limit (°)', String(this.overhangAngle), 'Faces leaning out more than this from vertical need support (45° is the usual rule).');
    this.note(body, `Checks ${target.label}. Overhangs turn orange until the model changes.`);
    const ok = await showDialog('Overhang check', body, [
      { label: 'Cancel', value: false },
      { label: 'Check', value: true, primary: true },
    ]);
    if (!ok) return;
    const a = Number(angle.value.replace('°', '').trim());
    if (!Number.isFinite(a) || a < 0 || a > 90) {
      this.status(`Overhang check: "${angle.value}" isn't an angle from 0 to 90.`);
      return;
    }
    this.overhangAngle = a;
    this.direction = dir.select.value as Direction;
    const up = this.direction === 'face' && face ? face.normal.negate() : DIRECTIONS.find((d) => d.value === this.direction)!.up!;
    const label = this.direction === 'face' ? 'selected face down' : DIRECTIONS.find((d) => d.value === this.direction)!.label;
    await this.showOverhangs(target.triangles, up, label);
  }

  private async showOverhangs(triangles: Triangle[], up: Vec3, label: string): Promise<void> {
    const a = this.overhangAngle;
    const r = overhangs(triangles, up, a);
    this.overlay.set('overhang', r.overhang);
    const ranked = rankOrientations(triangles, a);
    const best = ranked[0]!;
    const summary = r.overhang.length
      ? `${label}: ${area(r.overhangArea)} overhangs more than ${a}° and needs support (shown orange); ${area(r.bedArea)} rests on the bed.`
      : `${label}: no overhangs beyond ${a}°; ${area(r.bedArea)} rests on the bed.`;
    const suggest = `Least support: ${best.label} (${area(best.overhangArea)} to support, ${area(best.bedArea)} on the bed in ${best.bedFaces} flat face${best.bedFaces === 1 ? '' : 's'}).`;
    const short = r.overhang.length ? `${area(r.overhangArea)} needs support (orange), ${area(r.bedArea)} on the bed` : `no overhangs, ${area(r.bedArea)} on the bed`;
    this.status(`Overhangs, ${label}: ${short}. Least support: ${best.label}.`);
    const report = document.createElement('div');
    this.note(report, summary, false);
    this.note(report, suggest, false);
    this.note(report, `Downward faces beyond ${a}° in total: ${area(r.downwardArea)}; flat faces on the bed: ${r.bedFaces}.`, true);
    const table = document.createElement('table');
    table.className = 'print-table';
    table.innerHTML = '<tr><th>Up</th><th>Support area</th><th>On the bed</th><th>Bed faces</th></tr>';
    for (const o of ranked) {
      const row = table.insertRow();
      for (const text of [o.label, area(o.overhangArea), area(o.bedArea), String(o.bedFaces)]) row.insertCell().textContent = text;
      if (o === best) row.className = 'best';
    }
    report.append(table);
    this.note(report, `The first row needs the least support; ties go to the most bed contact. Rotate the part (or pick that direction in your slicer) to print it that way.`, true);
    const action = await showDialog('Overhangs', report, [
      ...(best.up.dot(up) < 0.999 ? [{ label: `Show ${best.label}`, value: 'best' as const }] : []),
      { label: 'Close', value: null, primary: true },
    ]);
    if (action === 'best') await this.showOverhangs(triangles, best.up, best.label);
  }

  // ---- Helpers -----------------------------------------------------------------------

  /** The one selected group/component, or null with a status message. */
  private oneBody(name: string): Instance | null {
    const insts = this.selection.instances;
    if (insts.length !== 1) {
      this.status(`${name}: select one group or component (a closed solid) first.`);
      return null;
    }
    return insts[0]!;
  }

  /** World triangles to check: the selected groups, else everything in the open context. */
  private targetTriangles(name: string): { triangles: Triangle[]; label: string } | null {
    const insts = this.selection.instances;
    const mesh = this.model.active;
    const only =
      insts.length > 0
        ? { faceIds: new Set<number>(), instanceIds: new Set(insts.map((i) => i.id)) }
        : { faceIds: new Set(mesh.faces.keys()), instanceIds: new Set(mesh.instances.keys()) };
    const triangles = modelTriangles(this.model, only);
    if (triangles.length === 0) {
      this.status(`${name}: there's nothing to check. Select a group or component, or draw something first.`);
      return null;
    }
    const label = insts.length === 1 ? this.name(insts[0]!) : insts.length > 1 ? `${insts.length} groups` : this.model.activeDefinition?.name ?? 'the whole model';
    return { triangles, label };
  }

  private name(inst: Instance): string {
    return this.model.definitions.get(inst.definition)?.name ?? 'the group';
  }

  /** "(1.2, 15.3, 1) mm" in the model's unit. */
  private point(p: Vec3): string {
    const k = MM_PER_UNIT[this.format.unit];
    const f = (x: number) => String(Math.round((x / k) * 100) / 100);
    return `(${f(p.x)}, ${f(p.y)}, ${f(p.z)}) ${this.format.unit}`;
  }

  private zoomTo(center: Vec3, radius: number): void {
    this.camera.zoomExtents(new THREE.Sphere(new THREE.Vector3(center.x, center.y, center.z), radius));
  }

  private inputRow(parent: HTMLElement, label: string, value: string, title?: string): HTMLInputElement {
    const row = document.createElement('label');
    row.className = 'dialog-row';
    const span = document.createElement('span');
    span.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'dialog-input';
    input.value = value;
    if (title) input.title = title;
    row.append(span, input);
    parent.append(row);
    return input;
  }

  private checkRow(parent: HTMLElement, label: string, checked: boolean): HTMLInputElement {
    const row = document.createElement('label');
    row.className = 'dialog-row';
    const span = document.createElement('span');
    span.textContent = label;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    row.append(span, input);
    parent.append(row);
    return input;
  }

  private note(parent: HTMLElement, text: string, small = true): void {
    const p = document.createElement('p');
    if (small) p.className = 'dialog-note';
    p.textContent = text;
    parent.append(p);
  }
}

function cm3(mm3: number): string {
  return `${(mm3 / 1000).toFixed(2)} cm³`;
}

function area(mm2: number): string {
  return mm2 >= 10_000 ? `${(mm2 / 100).toFixed(0)} cm²` : `${mm2.toFixed(mm2 < 10 ? 1 : 0)} mm²`;
}
