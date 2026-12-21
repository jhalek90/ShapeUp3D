import { Transform } from '../core/affine';
import {
  buildPayload,
  checkPaste,
  CLIPBOARD_MIME,
  describePayload,
  eraseItems,
  parseClipboardText,
  PasteError,
  pastePayload,
  serializePayload,
  type ClipboardPayload,
} from '../core/clipboard';
import { LockedError, type Model } from '../core/Model';
import type { Selection } from './Selection';

export interface ClipboardHost {
  model: Model;
  selection: Selection;
  setStatus(text: string): void;
  /** Abandons a tool operation in progress (and its live preview). */
  cancelTool(): void;
  /** Starts the Paste tool: the content follows the cursor until it is placed. */
  startPaste(payload: ClipboardPayload, unique: boolean): void;
}

interface Pending {
  kind: 'copy' | 'cut' | 'paste';
  inPlace: boolean;
  unique: boolean;
}

/**
 * Edit → Cut / Copy / Paste / Paste in Place. The copied content lives in an in-app
 * clipboard and, when the browser allows it, on the system clipboard too (our own
 * MIME type plus a plain-text form with a header line), so it can be pasted into
 * another ShapeUp3d tab or after a reload. Nothing is ever sent anywhere else.
 *
 * Ctrl+C / X / V are handled through the browser's own copy / cut / paste events
 * (the only way to read the system clipboard without a permission prompt); if an
 * event doesn't arrive, the in-app clipboard is used silently.
 */
export class ClipboardController {
  private payload: ClipboardPayload | null = null;
  private pending: Pending | null = null;

  constructor(private readonly host: ClipboardHost) {
    document.addEventListener('copy', (e) => this.onCopyEvent(e));
    document.addEventListener('cut', (e) => this.onCopyEvent(e));
    document.addEventListener('paste', (e) => this.onPasteEvent(e));
  }

  /** What Paste would use from the in-app clipboard. */
  get current(): ClipboardPayload | null {
    return this.payload;
  }

  set current(p: ClipboardPayload | null) {
    this.payload = p;
  }

  /**
   * Ctrl+C / Ctrl+X / Ctrl+V / Ctrl+Shift+V. Returns true for those keys; the caller
   * must NOT preventDefault them, or the browser's copy/paste event never fires.
   */
  keyDown(e: KeyboardEvent): boolean {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const key = e.key.toLowerCase();
    let p: Pending | null = null;
    if (key === 'c' && !e.shiftKey) p = { kind: 'copy', inPlace: false, unique: false };
    else if (key === 'x' && !e.shiftKey) p = { kind: 'cut', inPlace: false, unique: false };
    else if (key === 'v') p = { kind: 'paste', inPlace: e.shiftKey, unique: false };
    if (!p) return false;
    if (e.repeat) return true;
    this.arm(p);
    return true;
  }

  /** Edit → Copy / Cut. */
  copy(cut = false): void {
    this.arm({ kind: cut ? 'cut' : 'copy', inPlace: false, unique: false });
    // From a click, execCommand fires our copy event, which can write the system clipboard.
    try {
      document.execCommand('copy');
    } catch {
      // Not supported: the fallback below runs.
    }
  }

  /** Edit → Paste / Paste in Place / Paste as Unique: reads the system clipboard if the browser lets us. */
  async paste(inPlace: boolean, unique = false): Promise<void> {
    let text: string | null = null;
    try {
      text = (await navigator.clipboard?.readText?.()) ?? null;
    } catch {
      // Blocked or denied: use the in-app clipboard.
    }
    this.pasteText(text, inPlace, unique);
  }

  /** Copy (or cut) the selection into the in-app clipboard. Returns the payload, or null (with a status message). */
  copySelection(cut: boolean): ClipboardPayload | null {
    const { model, selection } = this.host;
    if (model.previewing) this.host.cancelTool();
    const items = { faces: selection.faces, edges: selection.edges, instances: selection.instances };
    const verb = cut ? 'cut' : 'copy';
    if (items.faces.length + items.edges.length + items.instances.length === 0) {
      this.host.setStatus(`Select something to ${verb} first.`);
      return null;
    }
    const payload = buildPayload(model, items, model.documentId);
    if (!payload) {
      this.host.setStatus(`Nothing to ${verb}: hidden groups and components are left out.`);
      return null;
    }
    if (cut) {
      this.host.cancelTool();
      try {
        model.transact('Cut', (m) => eraseItems(m, items));
      } catch (err) {
        if (!(err instanceof LockedError)) throw err;
        this.host.setStatus(`Can't cut: ${err.message}`);
        return null;
      }
      selection.clear();
    }
    this.payload = payload;
    this.host.setStatus(`${cut ? 'Cut' : 'Copied'} ${describePayload(payload)}. Ctrl+V pastes (Ctrl+Shift+V in place).`);
    return payload;
  }

  /** Pastes text from the system clipboard if it is ours (else the in-app clipboard). */
  pasteText(text: string | null, inPlace: boolean, unique: boolean): void {
    const parsed = parseClipboardText(text);
    if (parsed && !parsed.ok) {
      this.host.setStatus(parsed.error);
      return;
    }
    let payload = this.payload;
    // The newer of the two wins (another tab may have copied since).
    if (parsed?.ok && (!payload || parsed.payload.time > payload.time)) payload = parsed.payload;
    if (!payload) {
      this.host.setStatus('Nothing to paste: select something and copy it first (Ctrl+C).');
      return;
    }
    this.pastePayload(payload, inPlace, unique);
  }

  pastePayload(payload: ClipboardPayload, inPlace: boolean, unique: boolean): void {
    const { model, selection } = this.host;
    const opts = { source: model.documentId, unique };
    const refused = checkPaste(model, payload, opts);
    if (refused) {
      this.host.setStatus(refused);
      return;
    }
    if (!inPlace) {
      this.host.startPaste(payload, unique);
      return;
    }
    this.host.cancelTool();
    try {
      const r = model.transact('Paste in Place', (m, mdl) => pastePayload(mdl, m, payload, Transform.IDENTITY, opts), { scope: 'all' });
      const m = model.active;
      selection.set([
        ...r.faceIds.flatMap((id) => m.faces.get(id) ?? []),
        ...r.edgeIds.flatMap((id) => m.edges.get(id) ?? []),
        ...r.instanceIds.flatMap((id) => m.instances.get(id) ?? []),
      ]);
      this.host.setStatus(`Pasted ${describePayload(payload)} in place.`);
    } catch (err) {
      if (!(err instanceof PasteError || err instanceof LockedError)) throw err;
      this.host.setStatus(err.message);
    }
  }

  /** Remembers a copy/paste request until the browser's event for it arrives, with a fallback if it doesn't. */
  private arm(p: Pending): void {
    this.pending = p;
    setTimeout(() => {
      if (this.pending !== p) return;
      this.pending = null;
      if (p.kind === 'paste') {
        this.pasteText(null, p.inPlace, p.unique);
        return;
      }
      const payload = this.copySelection(p.kind === 'cut');
      if (payload) navigator.clipboard?.writeText?.(serializePayload(payload)).catch(() => undefined);
    }, 50);
  }

  private onCopyEvent(e: ClipboardEvent): void {
    const p = this.pending;
    if (!p || p.kind === 'paste') return; // someone copying text elsewhere on the page
    this.pending = null;
    const payload = this.copySelection(p.kind === 'cut');
    if (!payload || !e.clipboardData) return;
    const text = serializePayload(payload);
    e.preventDefault();
    try {
      e.clipboardData.setData('text/plain', text);
      e.clipboardData.setData(CLIPBOARD_MIME, JSON.stringify(payload));
    } catch {
      // A browser that refuses custom types still has the text form (or the in-app copy).
    }
  }

  private onPasteEvent(e: ClipboardEvent): void {
    const p = this.pending;
    if (!p || p.kind !== 'paste') return;
    this.pending = null;
    e.preventDefault();
    const data = e.clipboardData;
    let text: string | null = null;
    try {
      text = data?.getData(CLIPBOARD_MIME) || data?.getData('text/plain') || null;
    } catch {
      text = null;
    }
    // Our own MIME carries bare JSON; parseClipboardText accepts it with or without the header.
    this.pasteText(text, p.inPlace, p.unique);
  }
}
