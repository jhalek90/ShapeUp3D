import type { Instance } from '../core/Mesh';
import { bodyName, SOLID_NAMES, type SolidOp } from '../solids/booleans';
import { CtrlTap } from './locks';
import type { Tool, ToolContext, ToolPointerEvent } from './Tool';

/** Shared by the three solid tools and the Tools menu toggle. */
export const solidOptions = { keepOriginals: false };

/** Runs the boolean (loading Manifold, checking the bodies, reporting). Resolves true if it changed the model. */
export type RunBoolean = (op: SolidOp, instances: Instance[]) => Promise<boolean>;

const FIRST: Record<SolidOp, string> = {
  union: 'Union: click the first solid group or component.',
  subtract: 'Subtract: click the group to cut from (it keeps its name).',
  intersect: 'Intersect: click the first solid group or component.',
  trim: 'Trim: click the cutting group (it stays as it is).',
  split: 'Split: click the first solid group or component.',
  outerShell: 'Outer Shell: click the first solid group (or select them all, then pick the tool).',
};

const SECOND: Record<SolidOp, (first: string) => string> = {
  union: (n) => `Now click the group to merge with ${n}.`,
  subtract: (n) => `Now click the group to cut out of ${n} (it is subtracted).`,
  intersect: (n) => `Now click the group that overlaps ${n}; only the shared part is kept.`,
  trim: (n) => `Now click the group to trim with ${n}; ${n} is kept.`,
  split: (n) => `Now click the group overlapping ${n}: both are split into the parts outside and the overlap.`,
  outerShell: (n) => `Now click the group to wrap into one outer shell with ${n}.`,
};

/** Tools that act on the current selection at once (order doesn't matter for them), and how many they need. */
const ON_SELECTION: Partial<Record<SolidOp, number>> = { union: 2, intersect: 2, outerShell: 1, split: 2 };

/**
 * The solid tools, as in SketchUp: click the first body, then the second. Union,
 * Intersect and Outer Shell also act at once on a selection (Split on a selection
 * of exactly two). Ctrl (tap) toggles keeping the originals.
 */
export class SolidTool implements Tool {
  readonly name: string;
  private ctx!: ToolContext;
  private first: Instance | null = null;
  private hovered: Instance | null = null;
  private busy = false;
  private readonly ctrl = new CtrlTap();

  constructor(
    private readonly op: SolidOp,
    readonly id: string,
    readonly shortcut: string | undefined,
    private readonly runBoolean: RunBoolean,
  ) {
    this.name = SOLID_NAMES[op];
  }

  activate(ctx: ToolContext): void {
    this.ctx = ctx;
    this.first = null;
    this.hovered = null;
    ctx.setCursor('pointer');
    const selected = ctx.selection.instances;
    const min = ON_SELECTION[this.op];
    if (min !== undefined && selected.length >= min && (this.op !== 'split' || selected.length === 2)) {
      void this.execute(selected);
      return;
    }
    this.prompt();
  }

  deactivate(): void {
    this.ctx.highlight();
  }

  cancel(): void {
    this.first = null;
    this.updateHighlight();
    if (this.ctx) this.prompt();
  }

  pointerMove(e: ToolPointerEvent): void {
    this.hovered = this.instanceAt(e);
    this.updateHighlight();
  }

  pointerDown(e: ToolPointerEvent): void {
    if (e.button !== 0 || this.busy) return;
    const inst = this.instanceAt(e);
    if (!inst) {
      this.ctx.setStatus(`${this.name} works on groups and components: click one (make one with Ctrl+G).`);
      return;
    }
    if (!this.first) {
      this.first = inst;
      this.prompt();
      this.updateHighlight();
      return;
    }
    if (inst.id === this.first.id) return;
    void this.execute([this.first, inst]);
  }

  keyDown(e: KeyboardEvent): boolean {
    this.ctrl.keyDown(e);
    return false;
  }

  keyUp(e: KeyboardEvent): boolean {
    if (!this.ctrl.keyUp(e)) return false;
    solidOptions.keepOriginals = !solidOptions.keepOriginals;
    this.prompt();
    return true;
  }

  private async execute(instances: Instance[]): Promise<void> {
    this.busy = true;
    try {
      await this.runBoolean(this.op, instances);
    } finally {
      this.busy = false;
      this.first = null;
      this.hovered = null;
      this.updateHighlight();
    }
  }

  private prompt(): void {
    const step = this.first ? SECOND[this.op](bodyName(this.ctx.model, this.first)) : FIRST[this.op];
    this.ctx.setStatus(`${step} Ctrl = keep originals (${solidOptions.keepOriginals ? 'on' : 'off'}).`);
  }

  private instanceAt(e: ToolPointerEvent): Instance | null {
    const hit = this.ctx.inference.pick({ x: e.x, y: e.y, ray: this.ctx.viewport.ray(e.ndc) });
    return hit?.instance !== undefined ? (this.ctx.model.active.instances.get(hit.instance) ?? null) : null;
  }

  private updateHighlight(): void {
    if (!this.ctx) return;
    const list = [this.first, this.hovered].filter((i): i is Instance => !!i);
    this.ctx.highlight([], [], list);
  }
}
