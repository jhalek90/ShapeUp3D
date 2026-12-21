import type { Model } from '../core/Model';
import {
  makeUnique,
  nodeLabel,
  outlinerTree,
  renameDefinition,
  reparent,
  reparentProblem,
  resolvePath,
  setHidden,
  setInstanceName,
  setLocked,
  type OutlinerNode,
} from '../core/outliner';
import type { Selection } from './Selection';

/** What the Outliner needs from the app. */
export interface OutlinerHost {
  model: Model;
  selection: Selection;
  setStatus(text: string): void;
  /** Abandons an operation in progress before the outliner changes the model. */
  cancelTool(): void;
  makeGroup(kind: 'group' | 'component'): void;
  explodeSelection(): void;
}

type Side = 'left' | 'right';
const STORAGE_KEY = 'shapeup3d.outliner';
const key = (path: readonly number[]) => path.join('/');

const ICONS = {
  eye: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>',
  eyeOff:
    '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z" fill="none" stroke="currentColor" stroke-width="1.3" opacity=".45"/><path d="M2 14L14 2" stroke="currentColor" stroke-width="1.5"/></svg>',
  lock: '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="3" y="7" width="10" height="7" rx="1" fill="currentColor"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  unlock:
    '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="3" y="7" width="10" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5 7V5a3 3 0 0 1 5.8-1" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
};

/**
 * The Outliner (Window → Outliner): the tree of groups and components, docked
 * beside the view. Click selects (Ctrl toggles, Shift adds a range), double-click
 * opens for editing, F2 renames, the eye and lock buttons hide/lock, and dragging
 * a row onto another moves it into that group. Selection in the tree and in the
 * view are the same Selection, so they stay in sync. Below the tree: the selected
 * group/component's names, copy count, Make Unique, Explode and Make Group/Component.
 */
export class OutlinerPanel {
  readonly element: HTMLElement;
  private readonly tree: HTMLElement;
  private readonly details: HTMLElement;
  private readonly expanded = new Set<string>();
  private _open = false;
  private _side: Side = 'right';
  /** Path of the row being renamed inline. */
  private renaming: number[] | null = null;
  /** Last clicked row (Shift+click range anchor, F2 target). */
  private anchor: number[] | null = null;
  private dragging: number[] | null = null;
  private scheduled = false;
  private lastContext = '';
  private nodes = new Map<string, OutlinerNode>();

  constructor(
    private readonly workspace: HTMLElement,
    private readonly viewport: HTMLElement,
    private readonly host: OutlinerHost,
  ) {
    this.element = el('aside', 'outliner');
    this.element.tabIndex = -1;
    this.element.setAttribute('aria-label', 'Outliner');
    const head = el('div', 'ol-head');
    const title = el('span', 'ol-title', 'Outliner');
    const dock = button('ol-icon', '⇄', 'Dock the Outliner on the other side', () => this.setSide(this._side === 'right' ? 'left' : 'right'));
    const close = button('ol-icon', '×', 'Close the Outliner', () => this.setOpen(false));
    head.append(title, dock, close);
    this.tree = el('div', 'ol-tree');
    this.tree.setAttribute('role', 'tree');
    this.details = el('div', 'ol-details');
    this.element.append(head, this.tree, this.details);
    this.element.addEventListener('keydown', (e) => {
      if (e.key === 'F2' && !this.renaming) {
        e.preventDefault();
        e.stopPropagation();
        this.renameCurrent();
      }
    });

    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as { open?: boolean; side?: Side };
      if (saved.side === 'left' || saved.side === 'right') this._side = saved.side;
      this._open = saved.open === true;
    } catch {
      // Ignore unreadable settings.
    }
    this.place();

    host.model.onChange(() => {
      if (!host.model.previewing) this.schedule();
    });
    host.selection.onChange(() => this.schedule());
    this.render();
  }

  get isOpen(): boolean {
    return this._open;
  }

  get side(): Side {
    return this._side;
  }

  setOpen(open: boolean): void {
    this._open = open;
    this.save();
    this.place();
    if (open) this.render();
  }

  setSide(side: Side): void {
    this._side = side;
    this.save();
    this.place();
  }

  /** F2: rename the clicked row, else the one selected group/component. Opens the panel if needed. */
  renameCurrent(): void {
    if (!this._open) this.setOpen(true);
    const path = this.currentPath();
    if (!path) {
      this.host.setStatus('Select a group or component to rename it.');
      return;
    }
    this.expandTo(path);
    this.renaming = path;
    this.render();
  }

  private save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ open: this._open, side: this._side }));
    } catch {
      // Private mode etc.: the setting just isn't remembered.
    }
  }

  private place(): void {
    this.element.hidden = !this._open;
    this.element.classList.toggle('ol-left', this._side === 'left');
    if (this._side === 'left') this.workspace.insertBefore(this.element, this.viewport);
    else this.workspace.append(this.element);
  }

  private schedule(): void {
    if (this.scheduled || !this._open) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.render();
    });
  }

  /** The row F2 and the detail strip act on: the one selected instance, else the last clicked row. */
  private currentPath(): number[] | null {
    const sel = this.host.selection.instances;
    if (sel.length === 1) return [...this.host.model.editPath, sel[0]!.id];
    if (this.anchor && resolvePath(this.host.model, this.anchor)) return this.anchor;
    return null;
  }

  private expandTo(path: readonly number[]): void {
    for (let i = 1; i < path.length; i++) this.expanded.add(key(path.slice(0, i)));
  }

  // ---- Rendering -------------------------------------------------------------

  private render(): void {
    if (!this._open) return;
    // Don't replace the inline rename box while it's in use (removing it would commit it).
    if (this.renaming && this.tree.querySelector('input.ol-rename')) return this.renderDetails();
    const model = this.host.model;
    const context = key(model.editPath);
    if (context !== this.lastContext) {
      // Reveal the open group.
      this.lastContext = context;
      this.expandTo([...model.editPath, 0]);
    }
    const roots = outlinerTree(model);
    this.nodes.clear();
    const index = (ns: OutlinerNode[]) => ns.forEach((n) => (this.nodes.set(key(n.path), n), index(n.children)));
    index(roots);
    // Reveal what's selected in the view.
    for (const i of this.host.selection.instances) this.expandTo([...model.editPath, i.id]);

    if (this.renaming && !this.nodes.has(key(this.renaming))) this.renaming = null;
    this.tree.replaceChildren();
    this.tree.append(this.rootRow(roots.length));
    let selectedRow: HTMLElement | null = null;
    const add = (ns: OutlinerNode[], depth: number) => {
      for (const n of ns) {
        const row = this.row(n, depth);
        if (row.classList.contains('selected')) selectedRow ??= row;
        this.tree.append(row);
        if (n.children.length && this.expanded.has(key(n.path))) add(n.children, depth + 1);
      }
    };
    add(roots, 1);
    if (roots.length === 0) this.tree.append(el('div', 'ol-empty', 'No groups or components yet. Select geometry and use Make Group (Ctrl+G) or Make Component (G).'));
    const input = this.tree.querySelector<HTMLInputElement>('input.ol-rename');
    if (input) {
      input.focus();
      input.select();
    } else (selectedRow as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' });
    this.renderDetails();
  }

  private rootRow(count: number): HTMLElement {
    const model = this.host.model;
    const row = el('div', 'ol-row ol-root');
    row.dataset.path = '';
    row.classList.toggle('open', model.editPath.length === 0);
    row.append(el('span', 'ol-twisty'), el('span', 'ol-kind', '⌂'), el('span', 'ol-label', 'Model'), el('span', 'ol-count', count ? String(count) : ''));
    row.title = 'The top level. Click to close any open group; drop a row here to move it out of its group.';
    row.addEventListener('click', () => {
      this.anchor = null;
      if (this.openPath([])) this.host.selection.clear();
    });
    this.dropTarget(row, []);
    return row;
  }

  private row(n: OutlinerNode, depth: number): HTMLElement {
    const model = this.host.model;
    const parent = n.path.slice(0, -1);
    const inContext = key(parent) === key(model.editPath);
    const inst = inContext ? model.active.instances.get(n.id) : undefined;
    const selected = !!inst && this.host.selection.has(inst);

    const row = el('div', 'ol-row');
    row.dataset.path = key(n.path);
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-selected', String(selected));
    row.style.paddingLeft = `${4 + depth * 14}px`;
    row.classList.toggle('selected', selected);
    row.classList.toggle('open', n.open);
    row.classList.toggle('hidden-item', n.hidden);
    row.classList.toggle('locked-item', n.locked);

    const twisty = el('span', 'ol-twisty', n.children.length ? (this.expanded.has(key(n.path)) ? '▾' : '▸') : '');
    if (n.children.length) {
      twisty.addEventListener('click', (e) => {
        e.stopPropagation();
        const k = key(n.path);
        if (this.expanded.has(k)) this.expanded.delete(k);
        else this.expanded.add(k);
        this.render();
      });
    }
    const kind = el('span', `ol-kind ol-${n.kind}`, n.kind === 'component' ? '◈' : '▣');
    kind.title = n.kind === 'component' ? 'Component' : 'Group';
    row.append(twisty, kind);

    if (this.renaming && key(this.renaming) === key(n.path)) {
      const input = document.createElement('input');
      input.className = 'ol-rename';
      input.value = n.definitionName;
      input.maxLength = 120;
      input.title = n.kind === 'component' ? 'Component name (every copy shows it). Enter to save, Esc to cancel.' : 'Group name. Enter to save, Esc to cancel.';
      let finished = false;
      const finish = (commit: boolean) => {
        if (finished) return;
        finished = true;
        this.renaming = null;
        if (commit && input.value.trim() !== n.definitionName) this.renameDefinition(n, input.value);
        else this.render();
        this.element.focus();
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('dblclick', (e) => e.stopPropagation());
      row.append(input);
    } else {
      row.append(el('span', 'ol-label', nodeLabel(n)));
    }
    row.append(el('span', 'ol-count', n.kind === 'component' && n.instanceCount > 1 ? `×${n.instanceCount}` : ''));
    if (n.kind === 'component' && n.instanceCount > 1) row.lastElementChild!.setAttribute('title', `${n.instanceCount} copies share this definition`);

    const eye = button('ol-toggle ol-eye', '', n.hidden ? 'Hidden: click to show' : 'Click to hide', () => this.setFlag(n, 'hidden', !n.hidden));
    eye.innerHTML = n.hidden ? ICONS.eyeOff : ICONS.eye;
    eye.setAttribute('aria-pressed', String(n.hidden));
    const lock = button('ol-toggle ol-lock', '', n.locked ? 'Locked: click to unlock' : 'Click to lock (no moving, erasing or editing)', () => this.setFlag(n, 'locked', !n.locked));
    lock.innerHTML = n.locked ? ICONS.lock : ICONS.unlock;
    lock.setAttribute('aria-pressed', String(n.locked));
    row.append(eye, lock);

    row.addEventListener('click', (e) => this.clickRow(n, e));
    row.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (n.locked) {
        this.host.setStatus(`${n.definitionName} is locked. Unlock it to edit it.`);
        return;
      }
      if (this.openPath(n.path)) this.host.setStatus(`Editing ${n.definitionName}. Click outside it or press Esc to close.`);
    });

    row.draggable = !this.renaming;
    row.addEventListener('dragstart', (e) => {
      this.dragging = n.path;
      e.dataTransfer?.setData('text/plain', nodeLabel(n));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragend', () => {
      this.dragging = null;
      this.tree.querySelectorAll('.drop-target').forEach((r) => r.classList.remove('drop-target'));
    });
    this.dropTarget(row, n.path);
    return row;
  }

  private dropTarget(row: HTMLElement, target: number[]): void {
    const ok = () => !!this.dragging && reparentProblem(this.host.model, this.dragging, target) === null;
    row.addEventListener('dragover', (e) => {
      if (!ok()) return;
      e.preventDefault();
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drop-target');
      const from = this.dragging;
      this.dragging = null;
      if (from) this.moveInto(from, target);
    });
  }

  private renderDetails(): void {
    // Don't rebuild while the user is typing in it.
    if (this.details.contains(document.activeElement)) return;
    this.details.replaceChildren();
    const model = this.host.model;
    const sel = this.host.selection;
    const path = sel.instances.length === 1 ? [...model.editPath, sel.instances[0]!.id] : null;
    const n = path ? this.nodes.get(key(path)) : undefined;
    if (n) {
      const what = n.kind === 'component' ? `Component · ${n.instanceCount} ${n.instanceCount === 1 ? 'copy' : 'copies'} in the model` : 'Group';
      this.details.append(el('div', 'ol-what', what));
      this.details.append(
        this.field(n.kind === 'component' ? 'Definition' : 'Name', n.definitionName, n.kind === 'component' ? 'Renames the component: every copy shows the new name.' : 'Renames the group.', (v) =>
          this.renameDefinition(n, v),
        ),
      );
      if (n.kind === 'component') {
        this.details.append(this.field('Instance', n.name, 'A name for this copy only (optional).', (v) => this.setInstanceName(n, v), 'optional'));
      }
    } else if (sel.instances.length > 1) {
      this.details.append(el('div', 'ol-what', `${sel.instances.length} groups/components selected`));
    }
    const row = el('div', 'ol-actions');
    const unique = button('ol-btn', 'Make Unique', 'Give this copy its own definition, so editing it no longer changes the other copies', () => n && this.makeUnique(n));
    unique.disabled = !n || n.kind !== 'component' || n.instanceCount < 2;
    const explode = button('ol-btn', 'Explode', 'Replace the selected groups/components with their loose geometry', () => this.host.explodeSelection());
    explode.disabled = sel.instances.length === 0;
    const group = button('ol-btn', 'Make Group', 'Make a group from the selection (Ctrl+G)', () => this.host.makeGroup('group'));
    const comp = button('ol-btn', 'Make Component', 'Make a component from the selection (G)', () => this.host.makeGroup('component'));
    group.disabled = comp.disabled = sel.isEmpty;
    row.append(unique, explode, group, comp);
    this.details.append(row);
  }

  private field(label: string, value: string, title: string, commit: (v: string) => void, placeholder = ''): HTMLElement {
    const wrap = el('label', 'ol-field');
    wrap.title = title;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.maxLength = 120;
    input.placeholder = placeholder;
    input.dataset.field = label.toLowerCase();
    const done = () => {
      if (input.value.trim() !== value) commit(input.value);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        done();
        input.blur();
      } else if (e.key === 'Escape') {
        input.value = value;
        input.blur();
      }
    });
    input.addEventListener('change', done);
    input.addEventListener('blur', () => queueMicrotask(() => this.renderDetails()));
    wrap.append(el('span', '', label), input);
    return wrap;
  }

  // ---- Actions ---------------------------------------------------------------

  /** Opens the groups along `path` for editing (closing others first). False if one is locked or gone. */
  private openPath(path: readonly number[]): boolean {
    const model = this.host.model;
    const cur = model.editPath;
    if (key(cur) === key(path)) return true;
    this.host.cancelTool();
    let k = 0;
    while (k < cur.length && k < path.length && cur[k] === path[k]) k++;
    while (model.editPath.length > k) model.exit();
    for (let i = k; i < path.length; i++) {
      if (!model.enter(path[i]!)) {
        const r = resolvePath(model, path.slice(0, i + 1));
        this.host.setStatus(r?.instance.locked ? `${r.definition.name} is locked. Unlock it to select or edit what's inside.` : 'That group no longer exists.');
        return false;
      }
    }
    return true;
  }

  private clickRow(n: OutlinerNode, e: MouseEvent): void {
    const model = this.host.model;
    const parent = n.path.slice(0, -1);
    const sameContext = key(parent) === key(model.editPath);
    if (!this.openPath(parent)) return;
    const inst = model.active.instances.get(n.id);
    if (!inst) return;
    const sel = this.host.selection;
    if (sameContext && (e.ctrlKey || e.metaKey)) sel.toggle([inst]);
    else if (sameContext && e.shiftKey && this.anchor && key(this.anchor.slice(0, -1)) === key(parent)) {
      // A range of siblings, in tree order.
      const ids = [...model.active.instances.keys()];
      const a = ids.indexOf(this.anchor.at(-1)!);
      const b = ids.indexOf(n.id);
      if (a >= 0 && b >= 0) {
        const range = ids.slice(Math.min(a, b), Math.max(a, b) + 1).map((id) => model.active.instances.get(id)!);
        sel.add(range);
      } else sel.add([inst]);
      return;
    } else sel.set([inst]);
    this.anchor = n.path;
  }

  private run<T>(name: string, fn: (model: Model) => T, allowLocked = true): T | undefined {
    this.host.cancelTool();
    try {
      return this.host.model.transact(name, (_m, model) => fn(model), { scope: 'all', allowLocked });
    } catch (err) {
      this.host.setStatus((err as Error).message);
      return undefined;
    }
  }

  private renameDefinition(n: OutlinerNode, name: string): void {
    const what = n.kind === 'component' ? 'Rename Component' : 'Rename Group';
    this.run(what, (model) => renameDefinition(model, n.definition, name));
    this.render(); // also when nothing changed, to close the inline editor
    const def = this.host.model.definitions.get(n.definition);
    if (def && def.name !== n.definitionName) this.host.setStatus(`Renamed to ${def.name}${n.kind === 'component' && n.instanceCount > 1 ? ` (all ${n.instanceCount} copies)` : ''}.`);
  }

  private setInstanceName(n: OutlinerNode, name: string): void {
    this.run('Name Instance', (model) => {
      const r = resolvePath(model, n.path);
      if (r) setInstanceName(r.instance, name);
    });
  }

  private setFlag(n: OutlinerNode, flag: 'hidden' | 'locked', on: boolean): void {
    const model = this.host.model;
    // Locking or hiding the open group (or one around it) closes it first.
    if (on && model.editPath.length >= n.path.length && n.path.every((id, i) => model.editPath[i] === id)) this.openPath(n.path.slice(0, -1));
    const name = flag === 'hidden' ? (on ? 'Hide' : 'Unhide') : on ? 'Lock' : 'Unlock';
    this.run(name, (m) => {
      const r = resolvePath(m, n.path);
      if (!r) return;
      if (flag === 'hidden') setHidden(r.instance, on);
      else setLocked(r.instance, on);
    });
    if (flag === 'hidden' && on) {
      // Hidden things drop out of the selection, as in SketchUp.
      const inst = model.active.instances.get(n.id);
      if (inst && key(n.path.slice(0, -1)) === key(model.editPath)) this.host.selection.remove([inst]);
    }
    this.host.setStatus(`${name}: ${nodeLabel(n)}.`);
  }

  private makeUnique(n: OutlinerNode): void {
    const def = this.run('Make Unique', (model) => {
      const r = resolvePath(model, n.path);
      return r ? makeUnique(model, r.instance) : null;
    });
    if (def) this.host.setStatus(`This copy is now ${def.name}: editing it no longer changes the other ${n.instanceCount - 1}.`);
  }

  private moveInto(from: number[], target: number[]): void {
    const model = this.host.model;
    const problem = reparentProblem(model, from, target);
    if (problem) {
      this.host.setStatus(problem);
      return;
    }
    const src = resolvePath(model, from);
    const dst = target.length ? resolvePath(model, target) : null;
    this.host.cancelTool();
    model.exitAll();
    const moved = this.run(dst ? 'Move Into Group' : 'Move Out of Group', (m) => reparent(m, from, target), false);
    if (!moved) return;
    this.expandTo([...target, moved.id]);
    if (this.openPath(target)) {
      const inst = model.active.instances.get(moved.id);
      if (inst) this.host.selection.set([inst]);
    }
    this.host.setStatus(`Moved ${src?.definition.name ?? 'it'} ${dst ? `into ${dst.definition.name}` : 'to the top level'}.`);
  }
}

function el(tag: string, cls: string, text = ''): HTMLElement {
  const n = document.createElement(tag);
  n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function button(cls: string, text: string, title: string, run: () => void): HTMLButtonElement {
  const b = el('button', cls, text) as HTMLButtonElement;
  b.type = 'button';
  b.title = title;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    b.blur(); // keep keyboard shortcuts going to the app
    run();
  });
  b.addEventListener('dblclick', (e) => e.stopPropagation());
  return b;
}
