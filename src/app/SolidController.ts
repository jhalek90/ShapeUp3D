import type { Instance, Mesh } from '../core/Mesh';
import type { Model } from '../core/Model';
import { checkBodies, MIN_BODIES, SOLID_NAMES, solidOperation, type SolidOp } from '../solids/booleans';
import { loadManifold } from '../solids/manifold';
import { solidOptions } from '../tools/SolidTool';
import { showDialog } from '../ui/Dialog';
import type { Selection } from './Selection';
import type { StlController } from './StlController';

const VERB: Record<SolidOp, string> = {
  union: 'Merged',
  subtract: 'Subtracted',
  intersect: 'Intersected',
  trim: 'Trimmed',
  split: 'Split',
  outerShell: 'Wrapped',
};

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
    /** Opens the Solid Inspector on the given bodies. */
    private readonly inspect: (instances: Instance[]) => void,
  ) {}

  /** Resolves true if the model changed. */
  run = async (op: SolidOp, picked: Instance[]): Promise<boolean> => {
    const name = SOLID_NAMES[op];
    const min = MIN_BODIES[op];
    const ids = picked.map((i) => i.id);
    const resolve = () => ids.map((id) => this.model.active.instances.get(id)).filter((i): i is Instance => !!i);
    if (resolve().length < min) {
      this.status(`${name} needs ${min === 1 ? 'a group or component' : 'two or more groups or components'}.`);
      return false;
    }

    const problems = checkBodies(this.model, resolve());
    if (problems.length) {
      await this.refuse(name, problems.map((p) => p.message), problems.flatMap((p) => p.meshes), [...new Set(problems.map((p) => p.instance))]);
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
    if (instances.length < min) {
      this.status(`${name} cancelled: the groups changed while it was loading.`);
      return false;
    }

    const keepOriginals = solidOptions.keepOriginals;
    let result;
    try {
      result = this.model.transact(name, (mesh, model) => solidOperation(api, model, mesh, op, instances, { keepOriginals }), { scope: 'all' });
    } catch (err) {
      this.status(`${name} failed: ${(err as Error).message}`);
      return false;
    }
    if (result.instances.length === 0) {
      this.status(
        op === 'intersect' ? "Intersect: those groups don't overlap, so nothing is left. Nothing was changed."
        : op === 'trim' ? 'Trim: the cutter covers the whole group, so nothing would be left. Nothing was changed.'
        : `${name}: the result is empty. Nothing was changed.`, // prettier-ignore
      );
      return false;
    }
    this.selection.set(result.instances);
    const vol = (result.volume / 1000).toFixed(2);
    const names = result.instances.map((i) => this.model.definitions.get(i.definition)?.name ?? 'a new group');
    const kept = keepOriginals ? '; originals kept' : '';
    if (op === 'split') {
      this.status(`Split into ${result.instances.length} groups: ${names.join(', ')} (${vol} cm³ in all)${kept}.`);
    } else if (op === 'trim') {
      this.status(`Trimmed ${names[0]} with ${this.model.definitions.get(instances[0]!.definition)?.name ?? 'the cutter'}, which stays (${vol} cm³ left)${kept}.`);
    } else if (op === 'outerShell') {
      this.status(`Wrapped ${instances.length} group${instances.length === 1 ? '' : 's'} into one outer shell, ${names[0]} (${vol} cm³); inside geometry removed${kept}.`);
    } else {
      this.status(`${VERB[op]} ${instances.length} groups into ${names[0]} (${vol} cm³)${kept}.`);
    }
    return true;
  };

  private async refuse(name: string, messages: string[], meshes: Mesh[], bodies: Instance[]): Promise<void> {
    const body = document.createElement('div');
    for (const m of messages) {
      const p = document.createElement('p');
      p.textContent = m;
      body.append(p);
    }
    const note = document.createElement('p');
    note.className = 'dialog-note';
    note.textContent = `${name} only works on closed solids. Open Tools > Solid Inspector to see what's wrong and fix it, then try again.`;
    body.append(note);
    const action = await showDialog(`${name}: not a solid`, body, [
      ...(meshes.length ? [{ label: 'Show problems', value: 'show' as const }] : []),
      { label: 'Solid Inspector…', value: 'inspect' as const },
      { label: 'OK', value: null, primary: true },
    ]);
    if (action === 'show') this.stl.showProblems(new Set(meshes));
    else if (action === 'inspect') this.inspect(bodies);
    else this.status(messages.join(' '));
  }
}
