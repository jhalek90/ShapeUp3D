import type { Instance, Mesh } from '../core/Mesh';
import type { Model } from '../core/Model';
import { BOOLEAN_NAMES, booleanInstances, checkBodies, type BooleanOp } from '../solids/booleans';
import { loadManifold } from '../solids/manifold';
import { solidOptions } from '../tools/SolidTool';
import { showDialog } from '../ui/Dialog';
import type { Selection } from './Selection';
import type { StlController } from './StlController';

const VERB: Record<BooleanOp, string> = { union: 'Merged', subtract: 'Subtracted', intersect: 'Intersected' };

/**
 * Runs solid booleans for the tools and menu: loads the Manifold kernel on first
 * use, refuses bodies that aren't watertight (offering "Show problems"), and does
 * the operation as one undoable step.
 */
export class SolidController {
  constructor(
    private readonly model: Model,
    private readonly selection: Selection,
    private readonly stl: StlController,
    private readonly status: (text: string) => void,
  ) {}

  /** Resolves true if the model changed. */
  run = async (op: BooleanOp, picked: Instance[]): Promise<boolean> => {
    const name = BOOLEAN_NAMES[op];
    const ids = picked.map((i) => i.id);
    const resolve = () => ids.map((id) => this.model.active.instances.get(id)).filter((i): i is Instance => !!i);
    if (resolve().length < 2) {
      this.status(`${name} needs two or more groups or components.`);
      return false;
    }

    const problems = checkBodies(this.model, resolve());
    if (problems.length) {
      await this.refuse(name, problems.map((p) => p.message), problems.flatMap((p) => p.meshes));
      return false;
    }

    this.status(`${name}: loading the solid modeling engine…`);
    let api;
    try {
      api = await loadManifold();
    } catch (err) {
      this.status(`Couldn't load the solid modeling engine: ${(err as Error).message}`);
      return false;
    }
    // The model may have changed while loading (first use only); look the bodies up again.
    const instances = resolve();
    if (instances.length < 2) {
      this.status(`${name} cancelled: the groups changed while it was loading.`);
      return false;
    }

    const keepOriginals = solidOptions.keepOriginals;
    let result;
    try {
      result = this.model.transact(name, (mesh, model) => booleanInstances(api, model, mesh, op, instances, { keepOriginals }), { scope: 'all' });
    } catch (err) {
      this.status(`${name} failed: ${(err as Error).message}`);
      return false;
    }
    if (!result.instance) {
      this.status(op === 'intersect' ? 'Intersect: those groups don\'t overlap, so nothing is left. Nothing was changed.' : `${name}: the result is empty. Nothing was changed.`);
      return false;
    }
    this.selection.set([result.instance]);
    const vol = (result.volume / 1000).toFixed(2);
    this.status(`${VERB[op]} ${instances.length} groups into ${this.model.definitions.get(result.instance.definition)?.name ?? 'a new group'} (${vol} cm³)${keepOriginals ? '; originals kept' : ''}.`);
    return true;
  };

  private async refuse(name: string, messages: string[], meshes: Mesh[]): Promise<void> {
    const body = document.createElement('div');
    for (const m of messages) {
      const p = document.createElement('p');
      p.textContent = m;
      body.append(p);
    }
    const note = document.createElement('p');
    note.className = 'dialog-note';
    note.textContent = `${name} only works on closed solids. Fix the gaps (draw the missing faces), then try again.`;
    body.append(note);
    const show = await showDialog(`${name}: not a solid`, body, [
      ...(meshes.length ? [{ label: 'Show problems', value: true }] : []),
      { label: 'OK', value: false, primary: true },
    ]);
    if (show) this.stl.showProblems(new Set(meshes));
    else this.status(messages.join(' '));
  }
}
