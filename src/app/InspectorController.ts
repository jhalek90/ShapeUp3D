import { Transform } from '../core/affine';
import {
  bodyMeshes,
  DEFAULT_WELD_TOLERANCE,
  deleteInternalFaces,
  deleteLooseEdges,
  deleteStrayFaces,
  estimateMinWall,
  fillPlanarHoles,
  fixAll,
  inspectMesh,
  weldNearVertices,
  type BodyMesh,
  type Inspection,
} from '../core/inspect';
import { intersectFaces, type IntersectMode } from '../core/intersect';
import type { Vec3 } from '../core/math';
import type { Instance, Mesh } from '../core/Mesh';
import type { Model } from '../core/Model';
import { orientFaces } from '../core/solid';
import { formatLength, type LengthFormat } from '../units/length';
import { showDialog } from '../ui/Dialog';
import type { Selection } from './Selection';

/** Colours of the problem marks in the viewport. */
export const MARK = {
  gap: '#e02424', // open, tangled and reversed edges
  stray: '#2563eb', // loose edges, stray and internal faces
  crossing: '#d97706', // faces crossing each other
  wall: '#c026d3', // where the thinnest wall was measured
} as const;

/** Walls under this are flagged (two perimeters of a 0.4 mm nozzle). */
const THIN_WALL = 0.8;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The Solid Inspector (Tools menu) and Intersect Faces (Edit menu). The inspector
 * says why each selected group/component (or the open group, or the loose
 * geometry) isn't a solid, offers the safe fixes as buttons, and marks the
 * problems in the viewport. Every fix is one undoable step.
 */
export class InspectorController {
  /** World-space segments to draw, with their colour, until the model changes. */
  marks: [Vec3, Vec3, string][] = [];
  weldTolerance = DEFAULT_WELD_TOLERANCE;

  constructor(
    private readonly model: Model,
    private readonly selection: Selection,
    private readonly format: LengthFormat,
    private readonly status: (text: string) => void,
  ) {
    model.onChange(() => {
      if (!model.previewing) this.marks = [];
    });
  }

  // ---- Intersect Faces -------------------------------------------------------

  intersect(mode: IntersectMode): void {
    const faces = this.selection.faces;
    const instances = this.selection.instances;
    if (faces.length === 0 && instances.length === 0) {
      this.status('Intersect Faces: select the faces or groups to intersect first.');
      return;
    }
    const label = { model: 'with Model', selection: 'with Selection', context: 'with Context' }[mode];
    const result = this.model.transact(`Intersect Faces ${label}`, (_m, model) => intersectFaces(model, mode, { faces, instances }), { scope: 'all' });
    this.status(
      result.edges === 0
        ? `Intersect Faces ${label}: nothing crosses the selection, so nothing changed.`
        : `Intersect Faces ${label}: added ${plural(result.edges, 'edge')} in ${plural(result.meshes, 'group', 'groups or contexts')}. Faces are split along them.`,
    );
  }

  // ---- Solid Inspector -------------------------------------------------------

  /** Opens the inspector for the selection (or for `only`, e.g. bodies a solid tool refused). */
  async open(only?: Instance[]): Promise<void> {
    const ids = (only ?? this.selection.instances).map((i) => i.id);
    if (ids.length === 0 && this.model.active.faces.size === 0) {
      this.status('Solid Inspector: select a group or component to check (or open one).');
      return;
    }
    const body = document.createElement('div');
    const render = () => body.replaceChildren(...this.renderReport(ids, render));
    render();
    const action = await showDialog('Solid Inspector', body, [
      { label: 'Show problems', value: 'show' as const },
      { label: 'Close', value: null, primary: true },
    ]);
    if (action === 'show') this.showProblems(ids);
  }

  /** The bodies to inspect: the given instances, or the context being edited. */
  private targets(ids: number[]): { title: string; parts: BodyMesh[]; shared: string | null }[] {
    if (ids.length === 0) {
      const def = this.model.activeDefinition;
      return [{ title: def?.name ?? 'Loose geometry', parts: [{ mesh: this.model.active, name: def?.name ?? 'Loose geometry', toWorld: Transform.IDENTITY }], shared: null }];
    }
    const out: { title: string; parts: BodyMesh[]; shared: string | null }[] = [];
    for (const id of ids) {
      const inst = this.model.active.instances.get(id);
      if (!inst) continue;
      const def = this.model.definitions.get(inst.definition);
      const shared = def && def.kind === 'component' && this.model.instanceCount(def.id) > 1 ? def.name : null;
      out.push({ title: def?.name ?? 'Group', parts: bodyMeshes(this.model, inst), shared });
    }
    return out;
  }

  private renderReport(ids: number[], rerender: () => void): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    const tolRow = document.createElement('label');
    tolRow.className = 'dialog-row';
    const tolLabel = document.createElement('span');
    tolLabel.textContent = 'Weld distance';
    const tolInput = document.createElement('input');
    tolInput.type = 'number';
    tolInput.min = '0.001';
    tolInput.step = '0.005';
    tolInput.value = String(this.weldTolerance);
    tolInput.className = 'dialog-input';
    tolInput.title = 'Vertices closer than this (mm) count as one point that should be welded.';
    tolInput.addEventListener('change', () => {
      const v = Number(tolInput.value);
      if (Number.isFinite(v) && v >= 0.001) {
        this.weldTolerance = v;
        rerender();
      }
    });
    tolRow.append(tolLabel, tolInput);
    nodes.push(tolRow);

    const targets = this.targets(ids);
    if (targets.length === 0) {
      const p = document.createElement('p');
      p.textContent = 'The groups to inspect are gone (undone or deleted).';
      nodes.push(p);
      return nodes;
    }
    for (const t of targets) {
      for (const part of t.parts) {
        if (part.mesh.faces.size === 0 && part.mesh.edges.size === 0) continue;
        const label = part.name === t.title ? t.title : `${part.name} (inside ${t.title})`;
        nodes.push(this.partReport(label, part, t.shared, rerender));
      }
    }
    return nodes;
  }

  private partReport(label: string, part: BodyMesh, shared: string | null, rerender: () => void): HTMLElement {
    const box = document.createElement('div');
    box.className = 'dialog-parts';
    const r = inspectMesh(part.mesh, { weldTolerance: this.weldTolerance });
    const head = document.createElement('div');
    const name = escape(label);
    if (r.solid) {
      const vol = `${(r.volume / 1000).toFixed(2)} cm³`;
      head.innerHTML = `<span class="ok">✓</span> <b>${name}</b> is a solid, ${vol}.`;
      box.append(head);
      const wall = estimateMinWall(part.mesh, part.toWorld);
      const line = document.createElement('div');
      if (wall) {
        const thin = wall.thickness < THIN_WALL;
        line.innerHTML = `${thin ? '<span class="bad">⚠</span>' : '<span class="ok">✓</span>'} Thinnest wall ≈ ${escape(formatLength(wall.thickness, this.format))} (estimate)${thin ? `: under ${THIN_WALL} mm may not print with a 0.4 mm nozzle` : ''}.`;
      } else {
        line.textContent = 'Wall thickness: too detailed to estimate quickly.';
      }
      box.append(line);
    } else {
      head.innerHTML = `<span class="bad">⚠</span> <b>${name}</b> is not a solid:`;
      box.append(head);
    }

    const fix = (title: string, run: (mesh: Mesh) => string) => {
      const btn = document.createElement('button');
      btn.className = 'dialog-inline-btn';
      btn.textContent = title;
      btn.addEventListener('click', () => {
        const msg = this.model.transact(title, () => run(part.mesh), { scope: 'all' });
        this.status(msg);
        rerender();
      });
      return btn;
    };
    const issue = (text: string, ...buttons: HTMLElement[]) => {
      const li = document.createElement('div');
      li.className = 'dialog-issue';
      li.textContent = `• ${text}`;
      if (buttons.length) li.append(' ', ...buttons);
      box.append(li);
    };

    this.issues(r, issue, fix);
    if (!r.solid || r.nearVertices.length || r.tinyFaces.length) {
      const all = fix('Fix all safe problems', (mesh) => {
        const f = fixAll(mesh, { weldTolerance: this.weldTolerance });
        const done: string[] = [];
        if (f.looseEdges) done.push(`deleted ${plural(f.looseEdges, 'loose edge')}`);
        if (f.internalFaces) done.push(`deleted ${plural(f.internalFaces, 'internal face')}`);
        if (f.strayFaces) done.push(`deleted ${plural(f.strayFaces, 'stray face')}`);
        if (f.welded) done.push(`welded ${plural(f.welded, 'vertex', 'vertices')}`);
        if (f.holesFilled) done.push(`closed ${plural(f.holesFilled, 'hole')}`);
        if (f.flipped) done.push(`turned ${plural(f.flipped, 'face')} the right way out`);
        const left = remaining(inspectMesh(mesh, { weldTolerance: this.weldTolerance }));
        return `${label}: ${done.length ? done.join(', ') : 'nothing safe to fix'}.${left.length ? ` Not fixed: ${left.join('; ')}.` : ' It is a solid now.'}`;
      });
      all.classList.add('dialog-fix-all');
      box.append(all);
    }
    if (shared) {
      const note = document.createElement('div');
      note.className = 'dialog-note';
      note.textContent = `Fixes change every copy of the component ${shared}.`;
      box.append(note);
    }
    return box;
  }

  private issues(r: Inspection, issue: (text: string, ...b: HTMLElement[]) => void, fix: (title: string, run: (m: Mesh) => string) => HTMLElement): void {
    if (r.faces === 0) issue('It has no faces.');
    if (r.openEdges.length) {
      const flat = r.holes.filter((h) => h.planar).length;
      const text = `${plural(r.openEdges.length, 'open edge')} (gaps) around ${plural(r.holes.length, 'hole')}${flat < r.holes.length ? `, ${flat} of them flat` : ''}.`;
      if (flat) {
        issue(text, fix('Close flat holes', (m) => {
          // Faces must agree first: a hole is traced from the faces around it.
          orientFaces(m);
          const f = fillPlanarHoles(m);
          return `Closed ${plural(f.filled, 'hole')}${f.skipped ? `; ${plural(f.skipped, 'hole')} not flat or not a clean loop, left open (draw the missing faces)` : ''}.`;
        }));
      } else issue(`${text} None is flat, so draw the missing faces (or close them with lines).`);
    }
    if (r.tangledEdges.length) issue(`${plural(r.tangledEdges.length, 'edge')} where 3 or more faces meet (internal or stray faces usually cause this).`);
    if (r.touchingEdges.length) issue(`${plural(r.touchingEdges.length, 'edge')} where two bodies only touch along an edge. Move them apart or overlap them, then Union.`);
    if (r.reversedFaces) issue(`${plural(r.reversedFaces, 'face')} facing the wrong way.`, fix('Fix reversed faces', (m) => `Turned ${plural(orientFaces(m), 'face')} the right way out.`));
    if (r.internalFaces.length) issue(`${plural(r.internalFaces.length, 'internal face')} (walls inside the solid).`, fix('Delete internal faces', (m) => `Deleted ${plural(deleteInternalFaces(m), 'internal face')}.`));
    if (r.strayFaces.length) issue(`${plural(r.strayFaces.length, 'stray face')} (sticking out of the solid, or loose inside or beside it).`, fix('Delete stray faces', (m) => `Deleted ${plural(deleteStrayFaces(m), 'stray face')}.`));
    if (r.looseEdges.length) issue(`${plural(r.looseEdges.length, 'loose edge')} (edges without faces).`, fix('Delete loose edges', (m) => `Deleted ${plural(deleteLooseEdges(m), 'loose edge')}.`));
    if (r.nearVertices.length) {
      issue(
        `${plural(r.nearVertices.length, 'pair')} of vertices closer than ${formatLength(this.weldTolerance, this.format)} (should probably be one point).`,
        fix('Weld near vertices', (m) => `Welded ${plural(weldNearVertices(m, this.weldTolerance), 'vertex', 'vertices')}.`),
      );
    }
    if (r.tinyFaces.length) issue(`${plural(r.tinyFaces.length, 'face')} with (almost) no area. Welding near vertices often removes them.`);
    if (r.selfIntersections.length) {
      issue(`${plural(r.selfIntersections.length, 'pair')} of faces crossing each other. Use Edit > Intersect Faces and delete what's inside, or Outer Shell.`);
    }
  }

  /** Marks the problems of the inspected bodies in the viewport, until the next change. */
  showProblems(ids: number[]): void {
    const marks: [Vec3, Vec3, string][] = [];
    for (const t of this.targets(ids)) {
      for (const { mesh, toWorld } of t.parts) {
        const r = inspectMesh(mesh, { weldTolerance: this.weldTolerance });
        const seg = (a: Vec3, b: Vec3, color: string) => marks.push([toWorld.apply(a), toWorld.apply(b), color]);
        for (const e of [...r.openEdges, ...r.tangledEdges, ...r.touchingEdges, ...r.reversedEdges]) seg(e.v0.pos, e.v1.pos, MARK.gap);
        for (const e of r.looseEdges) seg(e.v0.pos, e.v1.pos, MARK.stray);
        for (const f of [...r.strayFaces, ...r.internalFaces]) for (const e of mesh.faceEdges(f)) seg(e.v0.pos, e.v1.pos, MARK.stray);
        for (const pair of r.selfIntersections) for (const f of pair) for (const e of mesh.faceEdges(f)) seg(e.v0.pos, e.v1.pos, MARK.crossing);
        if (r.solid) {
          const wall = estimateMinWall(mesh, toWorld);
          if (wall) marks.push([wall.from, wall.to, MARK.wall]);
        }
      }
    }
    this.marks = marks;
    this.status(
      marks.length === 0
        ? 'Solid Inspector: nothing to show.'
        : 'Shown: red = gaps, tangled or reversed edges; blue = loose edges, stray or internal faces; orange = crossing faces; purple = thinnest wall.',
    );
  }
}

/** Plain list of what still keeps a mesh from being a solid. */
export function remaining(r: Inspection): string[] {
  const out: string[] = [];
  if (r.openEdges.length) out.push(`${plural(r.holes.length, 'hole')} that couldn't be closed flat (${plural(r.openEdges.length, 'open edge')}): draw the missing faces`);
  if (r.tangledEdges.length) out.push(`${plural(r.tangledEdges.length, 'tangled edge')}`);
  if (r.touchingEdges.length) out.push(`${plural(r.touchingEdges.length, 'edge')} where bodies touch`);
  if (r.reversedFaces) out.push(`${plural(r.reversedFaces, 'reversed face')}`);
  if (r.internalFaces.length + r.strayFaces.length) out.push(`${plural(r.internalFaces.length + r.strayFaces.length, 'stray or internal face')}`);
  if (r.selfIntersections.length) out.push(`${plural(r.selfIntersections.length, 'pair')} of crossing faces`);
  if (!r.solid && out.length === 0 && r.volume <= 0) out.push('it encloses no volume');
  return out;
}

function escape(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
