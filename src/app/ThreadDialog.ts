import { COARSE_PITCH, threadPresets } from '../solids/thread';
import { threadSettings } from '../tools/ThreadTool';
import { selectRow, showDialog } from '../ui/Dialog';
import { formatLength, parseLength, type LengthFormat } from '../units/length';

/**
 * Tools → Thread Options…: the thread settings as a form (the same as typing them in the
 * Measurements box while the Thread tool is active). Returns false when cancelled.
 */
export async function threadOptionsDialog(format: LengthFormat, status: (text: string) => void): Promise<boolean> {
  const s = threadSettings;
  const body = document.createElement('div');
  const sizeValue = s.size ? `${s.size.nominal}x${s.size.pitch}` : 'auto';
  const presets = threadPresets();
  const known = presets.some((p) => `${p.nominal}x${p.pitch}` === sizeValue);
  const size = selectRow(
    'Size',
    [
      { value: 'auto', label: 'Match the hole / boss' },
      ...presets.map((p) => ({ value: `${p.nominal}x${p.pitch}`, label: `${p.label}${COARSE_PITCH[p.nominal] === p.pitch ? '' : ' (fine)'}` })),
      { value: 'custom', label: 'Custom…' },
    ],
    known || sizeValue === 'auto' ? sizeValue : 'custom',
  );
  body.append(size.row);
  const custom = input(body, 'Custom (diameter x pitch)', !known && s.size ? `${s.size.nominal}x${s.size.pitch}` : '7x1');
  const hand = selectRow('Hand', [{ value: 'right', label: 'Right-hand' }, { value: 'left', label: 'Left-hand' }], s.hand);
  body.append(hand.row);
  const clearance = input(body, 'Print clearance (radial)', formatLength(s.clearance, format), 'Internal threads get this much larger, external ones smaller. 0.2 mm suits most FDM printers; 0 gives the nominal ISO sizes.');
  const length = input(body, 'Length', s.length === null ? 'full' : formatLength(s.length, format), "'full' = the whole hole depth or boss length, from its open end.");
  const chamfer = input(body, 'Lead-in chamfer', formatLength(s.chamfer, format), '45° chamfer at the start, so the bolt finds the thread. 0 = none.');
  const runout = input(body, 'Runout', formatLength(s.runout, format), 'Where a thread stops inside the material, fade it out over this length. 0 = stop square.');
  const note = document.createElement('p');
  note.className = 'dialog-note';
  note.textContent =
    'ISO metric, 60° profile. Internal threads re-bore the hole to the minor diameter (D − 1.0825·P) and cut the groove to the major; external threads are formed on the boss (minor d − 1.2269·P). Print the hole axis vertical.';
  body.append(note);
  const ok = await showDialog('Thread Options', body, [
    { label: 'Cancel', value: false },
    { label: 'OK', value: true, primary: true },
  ]);
  if (!ok) return false;
  const next = { ...s };
  if (size.select.value === 'auto') next.size = null;
  else {
    const text = size.select.value === 'custom' ? custom.value : size.select.value;
    const m = /^\s*m?\s*(\d*\.?\d+)\s*[x×*]\s*(\d*\.?\d+)\s*$/i.exec(text);
    if (!m || !(Number(m[1]) > 0) || !(Number(m[2]) > 0)) {
      status(`Thread Options: "${text}" isn't a diameter x pitch, e.g. 7x1.`);
      return false;
    }
    next.size = { nominal: Number(m[1]), pitch: Number(m[2]) };
  }
  next.hand = hand.select.value === 'left' ? 'left' : 'right';
  const lengths: [HTMLInputElement, string, (v: number) => void][] = [
    [clearance, 'clearance', (v) => (next.clearance = v)],
    [chamfer, 'chamfer', (v) => (next.chamfer = v)],
    [runout, 'runout', (v) => (next.runout = v)],
  ];
  for (const [el, what, set] of lengths) {
    const v = parseLength(el.value, format.unit);
    if (v === null || v < 0) {
      status(`Thread Options: "${el.value}" isn't a ${what}.`);
      return false;
    }
    set(v);
  }
  if (/^\s*(full|through)?\s*$/i.test(length.value)) next.length = null;
  else {
    const v = parseLength(length.value, format.unit);
    if (v === null || v <= 0) {
      status(`Thread Options: "${length.value}" isn't a length.`);
      return false;
    }
    next.length = v;
  }
  Object.assign(threadSettings, next);
  return true;
}

function input(parent: HTMLElement, label: string, value: string, title?: string): HTMLInputElement {
  const row = document.createElement('label');
  row.className = 'dialog-row';
  const span = document.createElement('span');
  span.textContent = label;
  const el = document.createElement('input');
  el.type = 'text';
  el.className = 'dialog-input';
  el.value = value;
  if (title) el.title = title;
  row.append(span, el);
  parent.append(row);
  return el;
}
