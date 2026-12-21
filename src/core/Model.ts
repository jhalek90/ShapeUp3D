import { Transform } from './affine';
import { Mesh, type Instance, type MeshJSON } from './Mesh';

const MAX_UNDO = 200;

export type DefinitionKind = 'group' | 'component';

/**
 * The geometry behind groups and components. A group's definition is used by one
 * instance; a component's is shared, so editing one copy edits them all.
 */
export interface Definition {
  id: number;
  name: string;
  kind: DefinitionKind;
  mesh: Mesh;
  /**
   * Set while this definition is being edited: its geometry has been moved into
   * world coordinates by this transform (so every tool can work on it directly).
   */
  frame?: Transform;
}

export interface DefinitionJSON {
  id: number;
  name: string;
  kind: DefinitionKind;
  mesh: MeshJSON;
  frame?: number[];
}

export interface ModelJSON {
  root: MeshJSON;
  definitions: DefinitionJSON[];
  nextDefinitionId: number;
  /** Instance ids from the root down to the group being edited. */
  editPath: number[];
}

interface Snapshot {
  name: string;
  state: ModelJSON;
}

export interface TransactOptions {
  /**
   * 'active' (default): the operation only changes the mesh being edited (and
   * definitions it creates). 'all': it may change any mesh (e.g. Delete Guides).
   */
  scope?: 'active' | 'all';
  /**
   * Allow changing locked instances. Only for operations that change nothing a lock
   * protects (renaming, hiding, locking, Make Unique).
   */
  allowLocked?: boolean;
}

/** Thrown (and the model restored) when an operation would change a locked group/component. */
export class LockedError extends Error {}

/**
 * The document: geometry (the root mesh plus group/component definitions), the
 * group being edited, and undo history. Every change goes through `transact`.
 *
 * Editing inside a group: `enter` moves the group's geometry into world
 * coordinates (recording `frame`), so tools work on `active` without knowing about
 * transforms; `exit` moves it back. History stores whole-model snapshots.
 *
 * Performance: each mesh's serialized form is cached until that mesh may have
 * changed, so snapshots share the JSON of untouched meshes by reference, and
 * restoring a snapshot (undo, live previews) skips reloading meshes whose JSON is
 * the very object they were last loaded from. A big imported part you aren't
 * editing then costs nothing per operation.
 */
export class Model {
  /** The top level of the model. */
  readonly mesh = new Mesh();
  readonly definitions = new Map<number, Definition>();
  private nextDefinitionId = 1;
  private path: number[] = [];

  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private readonly listeners = new Set<() => void>();
  private _version = 0;
  private previewBase: ModelJSON | null = null;
  /** Serialized form of each mesh while it's known to be unchanged. */
  private jsonCache = new WeakMap<Mesh, MeshJSON>();
  private _epoch = 0;
  /** Random per page load; with the replace() count it tells documents apart (see documentId). */
  private readonly session = Math.random().toString(36).slice(2, 10);
  private generation = 0;

  /**
   * Identifies the open document (changes on New/Open), so a paste can tell whether
   * copied components came from this very document and may share its definitions.
   */
  get documentId(): string {
    return `${this.session}.${this.generation}`;
  }

  /**
   * Changes whenever a mesh other than the active one may have changed (entering
   * or leaving a group, an operation with scope 'all', replacing the model). Caches
   * of "everything but the active mesh" are valid while it stays the same, together
   * with mesh identity (meshes reloaded from a snapshot are new objects).
   */
  get epoch(): number {
    return this._epoch;
  }

  /** Increments on every change; renderers compare it to know when to rebuild. */
  get version(): number {
    return this._version;
  }

  // ---- Edit context ----------------------------------------------------------

  /** Instance ids from the root down to the group being edited ([] at top level). */
  get editPath(): readonly number[] {
    return this.path;
  }

  /** The mesh being edited: the root, or the open group's (world-coordinate) geometry. */
  get active(): Mesh {
    return this.activeDefinition?.mesh ?? this.mesh;
  }

  get activeDefinition(): Definition | null {
    let mesh = this.mesh;
    let def: Definition | null = null;
    for (const id of this.path) {
      const inst = mesh.instances.get(id);
      const d = inst && this.definitions.get(inst.definition);
      if (!d) return def;
      def = d;
      mesh = d.mesh;
    }
    return def;
  }

  /**
   * Opens a group/component (an instance in the active mesh) for editing. Returns
   * false if it can't be opened (missing, already open, or locked).
   */
  enter(instanceId: number): boolean {
    const inst = this.active.instances.get(instanceId);
    const def = inst && this.definitions.get(inst.definition);
    if (!inst || !def || def.frame || inst.locked) return false;
    this.endPreview();
    this.touch(def.mesh);
    this._epoch++;
    def.mesh.applyTransform(inst.transform);
    def.frame = inst.transform;
    this.path.push(instanceId);
    this.changed();
    return true;
  }

  /** Closes the innermost open group. Returns false if already at the top level. */
  exit(): boolean {
    const def = this.activeDefinition;
    if (!def) return false;
    this.endPreview();
    this.touch(def.mesh);
    this._epoch++;
    if (def.frame) def.mesh.applyTransform(def.frame.inverse());
    def.frame = undefined;
    this.path.pop();
    this.changed();
    return true;
  }

  exitAll(): void {
    while (this.exit());
  }

  addDefinition(kind: DefinitionKind, name?: string): Definition {
    const id = this.nextDefinitionId++;
    const def: Definition = { id, name: name ?? `${kind === 'group' ? 'Group' : 'Component'} ${id}`, kind, mesh: new Mesh() };
    this.definitions.set(id, def);
    return def;
  }

  /** Number of instances of a definition anywhere in the model. */
  instanceCount(definitionId: number): number {
    let n = 0;
    const count = (m: Mesh) => {
      for (const inst of m.instances.values()) if (inst.definition === definitionId) n++;
    };
    count(this.mesh);
    for (const d of this.definitions.values()) count(d.mesh);
    return n;
  }

  /**
   * Visits every mesh in the model with the transform taking its stored
   * coordinates to world coordinates, and the chain of instances leading to it.
   */
  traverse(visit: (mesh: Mesh, toWorld: Transform, path: readonly Instance[]) => void, options: { includeHidden?: boolean } = {}): void {
    // Hidden instances are skipped (not drawn, snapped to or exported), except the ones
    // on the edit path: the group being edited always shows.
    const editPath = this.path;
    const walk = (mesh: Mesh, toWorld: Transform, path: Instance[], onEditPath: boolean) => {
      visit(mesh, toWorld, path);
      for (const inst of mesh.instances.values()) {
        const def = this.definitions.get(inst.definition);
        if (!def || path.some((p) => p.definition === def.id)) continue; // guard against cycles
        const opened = onEditPath && editPath[path.length] === inst.id;
        if (inst.hidden && !opened && !options.includeHidden) continue;
        // A definition being edited stores world coordinates: undo its frame first.
        let t = toWorld.multiply(inst.transform);
        if (def.frame) t = t.multiply(def.frame.inverse());
        walk(def.mesh, t, [...path, inst], opened);
      }
    };
    walk(this.mesh, Transform.IDENTITY, [], true);
  }

  // ---- Transactions ----------------------------------------------------------

  /**
   * Runs `fn` on the active mesh as one undoable operation. If it throws, the
   * model is restored.
   */
  transact<T>(name: string, fn: (mesh: Mesh, model: Model) => T, options: TransactOptions = {}): T {
    this.endPreview();
    const before = this.toJSON();
    // Whatever fn may change no longer matches its cached JSON.
    this.touch(this.active);
    if (options.scope === 'all') this.touchAll();
    let result: T;
    let after: ModelJSON;
    try {
      result = fn(this.active, this);
      after = this.toJSON();
      if (!options.allowLocked) {
        const locked = changedLocked(before, after);
        if (locked) throw new LockedError(`${locked} is locked. Unlock it in the Outliner to change it.`);
      }
    } catch (err) {
      this.load(before);
      this.changed();
      throw err;
    }
    if (!sameContent(before, after)) {
      this.undoStack.push({ name, state: before });
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
      this.redoStack = [];
      this.changed();
    }
    return result;
  }

  get undoName(): string | null {
    return this.undoStack.at(-1)?.name ?? null;
  }

  get redoName(): string | null {
    return this.redoStack.at(-1)?.name ?? null;
  }

  /** Undoes the last operation; returns its name, or null if there was nothing to undo. */
  undo(): string | null {
    this.endPreview();
    const snap = this.undoStack.pop();
    if (!snap) return null;
    this.redoStack.push({ name: snap.name, state: this.toJSON() });
    this.load(snap.state);
    this.changed();
    return snap.name;
  }

  redo(): string | null {
    this.endPreview();
    const snap = this.redoStack.pop();
    if (!snap) return null;
    this.undoStack.push({ name: snap.name, state: this.toJSON() });
    this.load(snap.state);
    this.changed();
    return snap.name;
  }

  // ---- Live previews -------------------------------------------------------
  // A tool dragging an operation (Push/Pull, Move, ...) shows its result live:
  // beginPreview remembers the model, showPreview re-applies the operation from that
  // state on every mouse move, and endPreview puts the model back. The final
  // operation is then committed with transact, so it's one clean undo step.

  get previewing(): boolean {
    return this.previewBase !== null;
  }

  beginPreview(): void {
    this.previewBase ??= this.toJSON();
  }

  /**
   * Restores the state from beginPreview, then applies `fn` (if given) on the active mesh.
   * `scope: 'all'` when fn may change other meshes too (as in transact).
   */
  showPreview(fn?: (mesh: Mesh, model: Model) => void, options: TransactOptions = {}): void {
    if (!this.previewBase) return;
    this.load(this.previewBase);
    if (fn) {
      this.touch(this.active);
      if (options.scope === 'all') this.touchAll();
      try {
        fn(this.active, this);
        // Locked things don't follow a preview either (the commit would be refused).
        if (!options.allowLocked && changedLocked(this.previewBase, this.toJSON())) this.load(this.previewBase);
      } catch (err) {
        this.load(this.previewBase);
        console.warn('Preview failed', err);
      }
    }
    this.changed();
  }

  endPreview(): void {
    if (!this.previewBase) return;
    this.load(this.previewBase);
    this.previewBase = null;
    this.changed();
  }

  // ---- Serialization ---------------------------------------------------------

  /** Exact current state, including any open group (used for undo and previews). */
  toJSON(): ModelJSON {
    return {
      root: this.cachedJSON(this.mesh),
      definitions: [...this.definitions.values()].map((d) => ({
        id: d.id,
        name: d.name,
        kind: d.kind,
        mesh: this.cachedJSON(d.mesh),
        frame: d.frame?.toArray(),
      })),
      nextDefinitionId: this.nextDefinitionId,
      editPath: [...this.path],
    };
  }

  /**
   * The model as it should be saved: groups closed (geometry back in their own
   * coordinates) and definitions nothing uses any more dropped.
   */
  toDocumentJSON(): ModelJSON {
    const used = new Set<number>();
    const mark = (m: Mesh) => {
      for (const inst of m.instances.values()) {
        if (used.has(inst.definition)) continue;
        used.add(inst.definition);
        const d = this.definitions.get(inst.definition);
        if (d) mark(d.mesh);
      }
    };
    mark(this.mesh);
    const definitions: DefinitionJSON[] = [];
    for (const d of this.definitions.values()) {
      if (!used.has(d.id)) continue;
      let mesh = d.mesh.toJSON();
      if (d.frame) {
        const local = new Mesh();
        local.load(mesh);
        local.applyTransform(d.frame.inverse());
        mesh = local.toJSON();
      }
      definitions.push({ id: d.id, name: d.name, kind: d.kind, mesh });
    }
    return { root: this.mesh.toJSON(), definitions, nextDefinitionId: this.nextDefinitionId, editPath: [] };
  }

  private cachedJSON(mesh: Mesh): MeshJSON {
    let json = this.jsonCache.get(mesh);
    if (!json) {
      json = mesh.toJSON();
      this.jsonCache.set(mesh, json);
    }
    return json;
  }

  /** Marks a mesh as (possibly) changed. */
  private touch(mesh: Mesh): void {
    this.jsonCache.delete(mesh);
  }

  private touchAll(): void {
    this.touch(this.mesh);
    for (const d of this.definitions.values()) this.touch(d.mesh);
    this._epoch++;
  }

  private load(json: ModelJSON): void {
    // A mesh whose JSON is exactly the object it was last loaded from / saved as is unchanged: keep it.
    if (this.jsonCache.get(this.mesh) !== json.root) {
      this.mesh.load(json.root);
      this.jsonCache.set(this.mesh, json.root);
    }
    const old = this.definitions;
    const next = new Map<number, Definition>();
    for (const d of json.definitions) {
      const frame = d.frame ? new Transform(d.frame) : undefined;
      const prev = old.get(d.id);
      const sameFrame = (prev?.frame?.toArray().join() ?? '') === (d.frame?.join() ?? '');
      if (prev && sameFrame && this.jsonCache.get(prev.mesh) === d.mesh) {
        next.set(d.id, { ...prev, name: d.name, kind: d.kind, frame });
        continue;
      }
      const mesh = new Mesh();
      mesh.load(d.mesh);
      this.jsonCache.set(mesh, d.mesh);
      next.set(d.id, { id: d.id, name: d.name, kind: d.kind, mesh, frame });
    }
    this.definitions.clear();
    for (const [id, d] of next) this.definitions.set(id, d);
    this.nextDefinitionId = json.nextDefinitionId;
    this.path = [...json.editPath];
  }

  /** Replaces the whole model (opening a file, New); clears undo history. */
  replace(state: ModelJSON | MeshJSON): void {
    this.previewBase = null;
    this.generation++;
    this.jsonCache = new WeakMap();
    this._epoch++;
    this.load(isModelJSON(state) ? state : { root: state, definitions: [], nextDefinitionId: 1, editPath: [] });
    this.undoStack = [];
    this.redoStack = [];
    this.changed();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this._version++;
    for (const fn of this.listeners) fn();
  }
}

export function isModelJSON(x: ModelJSON | MeshJSON): x is ModelJSON {
  return 'root' in x;
}

/**
 * The name of a locked group/component that differs between two states (moved,
 * erased, repainted, regrouped, or its geometry or anything nested in it edited),
 * or null. Cheap when nothing is locked; unchanged meshes compare by reference.
 */
export function changedLocked(a: ModelJSON, b: ModelJSON): string | null {
  type Row = NonNullable<MeshJSON['instances']>[number];
  const lockedRows = (m: MeshJSON) => (m.instances ?? []).filter((r) => (r[4] as { locked?: boolean } | undefined)?.locked);
  const aDefs = new Map(a.definitions.map((d) => [d.id, d]));
  const bDefs = new Map(b.definitions.map((d) => [d.id, d]));
  const bMesh = (owner: number | null) => (owner === null ? b.root : bDefs.get(owner)?.mesh);
  const check = new Set<number>();
  const nameOf = (defId: number) => aDefs.get(defId)?.name ?? 'A group';
  const owners: [number | null, MeshJSON][] = [[null, a.root], ...a.definitions.map((d) => [d.id, d.mesh] as [number, MeshJSON])];
  for (const [owner, mesh] of owners) {
    const rows = lockedRows(mesh);
    if (rows.length === 0) continue;
    const other = bMesh(owner);
    if (other === mesh) {
      for (const r of rows) check.add(r[1]);
      continue;
    }
    const byId = new Map<number, Row>((other?.instances ?? []).map((r) => [r[0], r]));
    for (const r of rows) {
      const s = byId.get(r[0]);
      if (!s || s[1] !== r[1] || s[2].join() !== r[2].join() || (s[3] ?? null) !== (r[3] ?? null)) return nameOf(r[1]);
      check.add(r[1]);
    }
  }
  // The geometry inside locked instances, nested definitions included.
  const seen = new Set<number>();
  const strip = (m: MeshJSON) => JSON.stringify([m.vertices, m.edges, m.faces, m.instances, m.curves]);
  const queue = [...check].map((id) => [id, id] as [number, number]);
  while (queue.length) {
    const [id, top] = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const da = aDefs.get(id);
    const db = bDefs.get(id);
    if (!da) continue;
    if (!db || (da.frame?.join() ?? '') !== (db.frame?.join() ?? '')) return nameOf(top);
    if (da.mesh !== db.mesh && strip(da.mesh) !== strip(db.mesh)) return nameOf(top);
    for (const r of da.mesh.instances ?? []) queue.push([r[1], top]);
  }
  return null;
}

function sameContent(a: ModelJSON, b: ModelJSON): boolean {
  // nextId counters don't matter: something created and removed again is no change.
  const strip = (m: MeshJSON) => [m.vertices, m.edges, m.faces, m.guides, m.instances, m.curves];
  const key = (s: ModelJSON) =>
    JSON.stringify([strip(s.root), s.definitions.map((d) => [d.id, d.name, d.kind, strip(d.mesh), d.frame]), s.editPath]);
  return key(a) === key(b);
}
