import { getMaterial, PALETTE, type Finish } from '../core/materials';
import type { Model } from '../core/Model';
import { materialUsage } from '../core/paint';
import type { PaintSettings } from '../tools/PaintBucketTool';

/**
 * The Colours panel: the 32 palette swatches, Matte/Satin, Clear colour, the
 * eyedropper, Paint Selection, and the colours used in the model. Floats over the
 * top-left of the view while the Paint Bucket is active (or when opened from the
 * Tools menu).
 */
export class PaintPanel {
  readonly element: HTMLElement;
  private readonly current: HTMLElement;
  private readonly currentName: HTMLElement;
  private readonly swatches = new Map<string, HTMLButtonElement>();
  private readonly clear: HTMLButtonElement;
  private readonly finishButtons = new Map<Finish, HTMLButtonElement>();
  private readonly eyedropper: HTMLButtonElement;
  private readonly used: HTMLElement;
  private usedVersion = -1;

  constructor(
    parent: HTMLElement,
    private readonly settings: PaintSettings,
    private readonly model: Model,
    private readonly paintSelection: () => void,
    private readonly onClose: () => void,
  ) {
    const el = (tag: string, cls: string, text = '') => {
      const n = document.createElement(tag);
      n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    const button = (cls: string, text: string, title: string, run: () => void) => {
      const b = el('button', cls, text) as HTMLButtonElement;
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', () => {
        b.blur(); // keep keyboard shortcuts going to the app
        run();
      });
      return b;
    };

    this.element = el('div', 'paint-panel');
    this.element.hidden = true;
    // Clicks here must not reach the view (InputRouter listens on the canvas only, but be safe).
    this.element.addEventListener('pointerdown', (e) => e.stopPropagation());

    const head = el('div', 'pp-head');
    this.current = el('span', 'pp-swatch pp-current');
    this.currentName = el('span', 'pp-name');
    head.append(this.current, this.currentName, button('pp-close', '×', 'Close the Colours panel', () => this.onClose()));

    const grid = el('div', 'pp-grid');
    for (const c of PALETTE) {
      const b = button('pp-swatch', '', c.name, () => this.settings.set({ colour: c.id, eyedropper: false }));
      b.style.setProperty('--swatch', c.hex);
      b.dataset.colour = c.id;
      this.swatches.set(c.id, b);
      grid.append(b);
    }

    const row = el('div', 'pp-row');
    for (const f of ['matte', 'satin'] as const) {
      const b = button('pp-toggle', f === 'matte' ? 'Matte' : 'Satin', f === 'matte' ? 'Matte: no shine' : 'Satin: a soft sheen', () => this.settings.set({ finish: f }));
      this.finishButtons.set(f, b);
      row.append(b);
    }
    this.clear = button('pp-toggle pp-clear', 'Clear', 'Clear colour: back to the default (no colour)', () => this.settings.set({ colour: null, eyedropper: false }));
    this.eyedropper = button('pp-toggle', 'Pick', 'Eyedropper: click a face to pick up its colour (or Alt+click with the Paint Bucket)', () =>
      this.settings.set({ eyedropper: !this.settings.eyedropper }),
    );
    row.append(this.clear, this.eyedropper);

    const paintSel = button('pp-wide', 'Paint Selection', 'Paint every selected face, group and component with the current colour', () => this.paintSelection());

    const usedTitle = el('div', 'pp-label', 'In this model');
    this.used = el('div', 'pp-used');

    this.element.append(head, grid, row, paintSel, usedTitle, this.used);
    parent.append(this.element);
    settings.onChange(() => this.refresh());
    model.onChange(() => this.refreshUsed());
    this.refresh();
  }

  get visible(): boolean {
    return !this.element.hidden;
  }

  show(on: boolean): void {
    this.element.hidden = !on;
    if (on) this.refreshUsed();
  }

  private refresh(): void {
    const s = this.settings;
    const m = getMaterial(s.material);
    this.current.style.setProperty('--swatch', m?.colour ?? 'transparent');
    this.current.classList.toggle('pp-none', !m);
    this.current.classList.toggle('pp-satin', m?.finish === 'satin');
    this.currentName.textContent = s.eyedropper ? 'Click a face to pick up its colour' : m ? m.name : 'Clear colour (default)';
    for (const [id, b] of this.swatches) b.classList.toggle('active', id === s.colour);
    for (const b of this.swatches.values()) b.classList.toggle('pp-satin', s.finish === 'satin');
    for (const [f, b] of this.finishButtons) b.classList.toggle('active', f === s.finish);
    this.clear.classList.toggle('active', s.colour === null);
    this.eyedropper.classList.toggle('active', s.eyedropper);
  }

  /** The colours used in the model, with counts; clicking one makes it current. */
  private refreshUsed(): void {
    if (!this.visible || this.usedVersion === this.model.version) return;
    this.usedVersion = this.model.version;
    this.used.replaceChildren();
    const usage = materialUsage(this.model).filter((u) => u.material);
    if (usage.length === 0) {
      this.used.textContent = 'No colours yet.';
      return;
    }
    for (const u of usage) {
      const m = getMaterial(u.material);
      if (!m) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'pp-used-item';
      const sw = document.createElement('span');
      sw.className = `pp-swatch pp-mini${m.finish === 'satin' ? ' pp-satin' : ''}`;
      sw.style.setProperty('--swatch', m.colour);
      const parts = [u.faces ? `${u.faces} face${u.faces === 1 ? '' : 's'}` : '', u.instances ? `${u.instances} group${u.instances === 1 ? '' : 's'}` : ''].filter(Boolean);
      item.append(sw, document.createTextNode(`${m.name}: ${parts.join(', ')}`));
      item.title = `Use ${m.name}`;
      item.addEventListener('click', () => {
        item.blur();
        this.settings.setMaterial(m.id);
      });
      this.used.append(item);
    }
  }
}
