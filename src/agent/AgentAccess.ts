import type { MenuItem } from '../ui/Menu';
import type { BridgeClient, BridgeState, Refusal } from './client';
import type { AccessMode, AgentHost } from './handlers';
import type { LogEntry } from './protocol';

// Agent access: the Off / Read only / Read + edit switch (remembered in localStorage,
// default Off), the status-bar indicator, the Agent log panel, Stop agent, and the
// "Connect to local agent" dialog (port + pairing code, for the hosted app). The bridge
// code itself is loaded only when access is switched on. In all builds unless built with
// VITE_AGENT_BRIDGE=0 (see App). The dev server connects without a code (token file).

const STORAGE_KEY = 'shapeup3d.agentAccess';
/** The bridge port is remembered; the pairing code never is. */
const PORT_KEY = 'shapeup3d.agentPort';
const DEFAULT_PORT = 5180;
const BRIDGE_COMMAND = 'npx -y shapeup3d-mcp';
const LABELS: Record<AccessMode, string> = { off: 'Off', read: 'Read only', edit: 'Read + edit' };

export class AgentAccess {
  private mode: AccessMode = 'off';
  private client: BridgeClient | null = null;
  private loading: Promise<void> | null = null;
  private state: BridgeState | 'off' = 'off';
  private detail = '';
  private readonly indicator: HTMLButtonElement;
  private panel: HTMLElement | null = null;
  private readonly log: LogEntry[] = [];
  private flash: number | undefined;
  private dialog: { root: HTMLElement; port: HTMLInputElement; code: HTMLInputElement; access: HTMLSelectElement; status: HTMLElement; hint: HTMLElement; disconnect: HTMLButtonElement } | null = null;

  constructor(
    private readonly host: AgentHost,
    statusbar: HTMLElement,
    private readonly status: (text: string) => void,
  ) {
    this.indicator = document.createElement('button');
    this.indicator.id = 'agent-indicator';
    this.indicator.type = 'button';
    this.indicator.title = 'Agent access (click for the Agent log)';
    this.indicator.addEventListener('click', () => this.toggleLog());
    statusbar.insertBefore(this.indicator, statusbar.children[1] ?? null);
    const saved = localStorage.getItem(STORAGE_KEY);
    this.setMode(saved === 'read' || saved === 'edit' ? saved : 'off', false);
  }

  get accessMode(): AccessMode {
    return this.mode;
  }

  menuItems(): MenuItem[] {
    const option = (mode: AccessMode): MenuItem => ({ label: `Agent access: ${LABELS[mode]}`, run: () => this.setMode(mode), checked: () => this.mode === mode });
    return [
      { label: 'Connect to Local Agent…', run: () => this.openConnect() },
      { separator: true },
      option('off'),
      option('read'),
      option('edit'),
      { separator: true },
      { label: 'Agent Log…', run: () => this.toggleLog(true) },
      { label: 'Stop Agent', run: () => this.stop() },
    ];
  }

  /** The remembered bridge port (default 5180). */
  get port(): number {
    const p = Number(localStorage.getItem(PORT_KEY));
    return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : DEFAULT_PORT;
  }

  /**
   * Pairs with a local bridge: remembers the port (never the code), switches access on
   * (Read only if it was off) and connects.
   */
  async connect(port: number, code: string, mode: AccessMode = this.mode === 'off' ? 'read' : this.mode): Promise<void> {
    localStorage.setItem(PORT_KEY, String(port));
    if (mode === 'off') mode = 'read';
    this.mode = mode;
    localStorage.setItem(STORAGE_KEY, mode);
    await this.startClient(false);
    this.client?.pair({ port, code });
    this.status(`Agent access: ${LABELS[mode]}. Pairing with the agent bridge on port ${port}…`);
    this.render();
  }

  setMode(mode: AccessMode, announce = true): void {
    this.mode = mode;
    localStorage.setItem(STORAGE_KEY, mode);
    if (mode === 'off') {
      this.client?.stop();
      this.client = null;
      this.state = 'off';
      this.detail = '';
    } else if (!this.client) void this.startClient();
    else if (this.state === 'replaced' || this.state === 'refused') this.client.start();
    if (announce) this.status(mode === 'off' ? 'Agent access is off.' : `Agent access: ${LABELS[mode]}. Agents in this project can ${mode === 'edit' ? 'see and change' : 'see'} the model.`);
    this.render();
    // Hosted builds have no dev server to hand out a token: ask for the pairing code.
    if (announce && mode !== 'off' && !import.meta.env.DEV && !this.client?.paired && this.state !== 'connected') this.openConnect();
  }

  /** Stop agent: disconnects the bridge and switches access off. */
  stop(): void {
    const was = this.state === 'connected';
    this.setMode('off', false);
    this.status(was ? 'Stopped the agent: disconnected and Agent access is off.' : 'Agent access is off.');
  }

  private async startClient(autoStart = true): Promise<void> {
    if (this.client) return;
    this.loading ??= (async () => {
      const { BridgeClient } = await import('./client');
      if (this.mode === 'off' || this.client) return;
      this.client = new BridgeClient(
        this.host,
        () => this.mode,
        (state, detail) => {
          const was = this.state;
          this.state = state;
          this.detail = detail;
          // Say it once when it connects or is refused (the pairing hint would linger otherwise).
          if (state !== was && (state === 'connected' || state === 'refused')) this.status(detail);
          this.render();
        },
        (entry) => this.logged(entry),
      );
      if (autoStart) this.client.start();
    })().finally(() => (this.loading = null));
    await this.loading;
  }

  private logged(entry: LogEntry): void {
    this.log.push(entry);
    if (this.log.length > 50) this.log.shift();
    this.indicator.classList.add('busy');
    clearTimeout(this.flash);
    this.flash = window.setTimeout(() => this.indicator.classList.remove('busy'), 600);
    this.renderLog();
  }

  private render(): void {
    const i = this.indicator;
    const connected = this.state === 'connected';
    const word = connected ? 'connected' : this.state === 'replaced' ? 'other window' : this.state === 'unpaired' ? 'not paired' : this.state === 'refused' ? 'refused' : 'waiting';
    i.textContent = this.mode === 'off' ? 'Agent: off' : `Agent: ${this.mode === 'edit' ? 'edit' : 'read'} · ${word}`;
    i.className = this.mode === 'off' ? 'off' : connected ? `connected ${this.mode}` : 'waiting';
    i.title = this.mode === 'off' ? 'Agent access is off (Agent menu to switch it on). Click for the Agent log.' : `${this.detail} Click for the Agent log.`;
    this.renderLog();
    this.renderConnect();
  }

  // ---- Connect to local agent ---------------------------------------------------------

  /** Opens the "Connect to local agent" dialog (stays open, showing the live status). */
  openConnect(): void {
    if (this.dialog) {
      this.dialog.code.focus();
      return;
    }
    const root = document.createElement('div');
    root.className = 'dialog-backdrop';
    root.id = 'agent-connect';
    const box = document.createElement('div');
    box.className = 'dialog agent-connect';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'agent-connect-title');
    const h = document.createElement('h2');
    h.id = 'agent-connect-title';
    h.textContent = 'Connect to local agent';
    const intro = document.createElement('p');
    intro.className = 'dialog-note';
    intro.textContent =
      'Lets an AI agent on this computer (Claude Code, Claude Desktop or another MCP client) see and edit this model through the shapeup3d-mcp bridge. The model stays on your computer.';

    const port = input('agent-port', 'number', String(this.port));
    port.min = '1024';
    port.max = '65535';
    const code = input('agent-code', 'text', '');
    code.placeholder = 'XXXX-XXXX';
    code.maxLength = 12;
    code.autocomplete = 'off';
    code.spellcheck = false;
    const access = document.createElement('select');
    access.id = 'agent-mode';
    access.add(new Option('Read only', 'read'));
    access.add(new Option('Read + edit', 'edit'));
    access.value = this.mode === 'edit' ? 'edit' : 'read';
    const status = document.createElement('p');
    status.className = 'agent-connect-status';
    status.setAttribute('role', 'status');
    const hint = document.createElement('div');
    hint.className = 'agent-connect-hint';

    const footer = document.createElement('div');
    footer.className = 'dialog-buttons';
    const doConnect = () => {
      const p = Number(port.value);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) {
        status.textContent = 'The port must be a number from 1024 to 65535.';
        port.focus();
        return;
      }
      if (!code.value.trim()) {
        status.textContent = 'Enter the pairing code your bridge shows (or ask your agent for it).';
        code.focus();
        return;
      }
      void this.connect(p, code.value.trim(), access.value as AccessMode);
      code.value = '';
    };
    const disconnect = dialogButton('Disconnect', () => this.stop());
    const connectBtn = dialogButton('Connect', doConnect, true);
    footer.append(disconnect, dialogButton('Close', () => this.closeConnect()), connectBtn);
    access.addEventListener('change', () => {
      if (this.mode !== 'off') this.setMode(access.value as AccessMode);
    });

    box.append(h, intro, row('Port', port), row('Pairing code', code), row('Access', access), status, hint, footer);
    root.append(box);
    root.addEventListener('mousedown', (e) => {
      if (e.target === root) this.closeConnect();
    });
    // Keep typing in the dialog away from the modeling shortcuts.
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') this.closeConnect();
      else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        doConnect();
      }
    });
    document.body.append(root);
    this.dialog = { root, port, code, access, status, hint, disconnect };
    this.renderConnect();
    code.focus();
  }

  closeConnect(): void {
    this.dialog?.root.remove();
    this.dialog = null;
  }

  private renderConnect(): void {
    const d = this.dialog;
    if (!d) return;
    const connected = this.state === 'connected';
    d.status.className = `agent-connect-status ${connected ? 'ok' : this.state === 'refused' || this.state === 'replaced' ? 'bad' : ''}`;
    d.status.textContent =
      this.mode === 'off'
        ? 'Not connected. Agent access is off.'
        : connected
          ? `${this.detail} Access: ${LABELS[this.mode]}.`
          : this.detail || 'Not connected.';
    d.disconnect.disabled = this.mode === 'off';
    if (this.mode !== 'off') d.access.value = this.mode;
    d.hint.replaceChildren(...troubleshooting(this.client?.refusal ?? null, connected, d.port.value || String(this.port)));
  }

  private toggleLog(open?: boolean): void {
    if (this.panel && open !== true) {
      this.panel.remove();
      this.panel = null;
      return;
    }
    if (!this.panel) {
      this.panel = document.createElement('section');
      this.panel.id = 'agent-log';
      document.body.append(this.panel);
    }
    this.renderLog();
  }

  private renderLog(): void {
    const p = this.panel;
    if (!p) return;
    p.replaceChildren();
    const head = document.createElement('header');
    const title = document.createElement('strong');
    title.textContent = `Agent log · ${LABELS[this.mode]}${this.state === 'connected' ? ' · connected' : ''}`;
    const stop = button('Stop agent', () => this.stop());
    stop.disabled = this.mode === 'off';
    head.append(title, stop, button('×', () => this.toggleLog()));
    const list = document.createElement('ol');
    for (const e of [...this.log].reverse()) {
      const li = document.createElement('li');
      li.className = e.ok ? 'ok' : 'error';
      const time = new Date(e.time).toLocaleTimeString();
      li.textContent = `${time}  ${e.tool}  ${e.ok ? 'ok' : 'error'}: ${e.text}`;
      li.title = `${e.ms} ms`;
      list.append(li);
    }
    if (!this.log.length) {
      const li = document.createElement('li');
      li.textContent = this.mode === 'off' ? 'Agent access is off.' : 'No agent calls yet.';
      list.append(li);
    }
    p.append(head, list);
  }
}

/** Plain hints for the dialog, led by the one that fits the last refusal. */
function troubleshooting(refusal: Refusal | null, connected: boolean, port: string): HTMLElement[] {
  if (connected) return [];
  const p = (text: string, cmd?: string) => {
    const el = document.createElement('p');
    el.textContent = text;
    if (cmd) {
      const c = document.createElement('code');
      c.textContent = cmd;
      el.append(' ', c);
    }
    return el;
  };
  const lead: Partial<Record<Refusal, HTMLElement>> = {
    bad_code: p('Each bridge start makes a new code: ask your agent "what is the ShapeUp3d pairing code?", or read it in the bridge output.'),
    locked: p('Too many wrong codes: the bridge waits 60 s before it accepts another try.'),
    origin: p('To allow this address, start the bridge (in your agent\'s MCP config) as:', `${BRIDGE_COMMAND} --allow-origin ${location.origin}`),
    protocol: p('The bridge and this page are different versions. Update the bridge (npx shapeup3d-mcp@latest) or reload the page.'),
    session: p('This page was unpaired: another page paired, or the bridge restarted. Enter the current code.'),
    blocked: p('This browser blocks pages on https from talking to ws://127.0.0.1. Chrome, Edge and Firefox allow it; Safari may not. Use one of those, or run ShapeUp3d locally (npm run dev).'),
    not_running: p(`Nothing answers on port ${port}. Start the bridge: add it to your agent and start a session, or run it in a terminal:`, BRIDGE_COMMAND),
  };
  const out: HTMLElement[] = [];
  if (refusal && lead[refusal]) out.push(lead[refusal]!);
  const more = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Setup and troubleshooting';
  more.append(
    summary,
    p('1. Add the bridge to your agent once, e.g. Claude Code:', 'claude mcp add shapeup3d -- npx -y shapeup3d-mcp'),
    p('2. Start an agent session and ask it for the ShapeUp3d pairing code (or run the bridge in a terminal and read the code there).'),
    p(`3. Enter the port (default ${DEFAULT_PORT}) and the code here, then Connect. The code is never stored or sent anywhere but your own computer.`),
    p('Chrome or Edge may ask to let this site access apps on this device: allow it. Safari may block the connection: use Chrome, Edge or Firefox, or run ShapeUp3d locally.'),
  );
  out.push(more);
  return out;
}

function input(id: string, type: string, value: string): HTMLInputElement {
  const el = document.createElement('input');
  el.id = id;
  el.type = type;
  el.value = value;
  el.className = 'dialog-input';
  return el;
}

function row(label: string, control: HTMLElement): HTMLElement {
  const r = document.createElement('label');
  r.className = 'dialog-row';
  const span = document.createElement('span');
  span.textContent = label;
  r.append(span, control);
  return r;
}

function dialogButton(label: string, run: () => void, primary = false): HTMLButtonElement {
  const b = button(label, run);
  b.className = primary ? 'dialog-btn primary' : 'dialog-btn';
  return b;
}

function button(label: string, run: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', run);
  return b;
}
