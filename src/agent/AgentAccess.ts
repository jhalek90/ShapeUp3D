import type { MenuItem } from '../ui/Menu';
import type { BridgeClient, BridgeState } from './client';
import type { AccessMode, AgentHost } from './handlers';
import type { LogEntry } from './protocol';

// Agent access: the Off / Read only / Read + edit switch (remembered in localStorage,
// default Off), the status-bar indicator, the Agent log panel and Stop agent. The
// bridge code itself is loaded only when access is switched on.

const STORAGE_KEY = 'shapeup3d.agentAccess';
const LABELS: Record<AccessMode, string> = { off: 'Off', read: 'Read only', edit: 'Read + edit' };

/** Agent access exists in dev builds, and in production only when built with VITE_AGENT_BRIDGE=1. */
export function agentAccessAvailable(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_AGENT_BRIDGE === '1';
}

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
    return [option('off'), option('read'), option('edit'), { separator: true }, { label: 'Agent Log…', run: () => this.toggleLog(true) }, { label: 'Stop Agent', run: () => this.stop() }];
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
    else if (this.state === 'replaced') this.client.start();
    if (announce) this.status(mode === 'off' ? 'Agent access is off.' : `Agent access: ${LABELS[mode]}. Agents in this project can ${mode === 'edit' ? 'see and change' : 'see'} the model.`);
    this.render();
  }

  /** Stop agent: disconnects the bridge and switches access off. */
  stop(): void {
    const was = this.state === 'connected';
    this.setMode('off', false);
    this.status(was ? 'Stopped the agent: disconnected and Agent access is off.' : 'Agent access is off.');
  }

  private async startClient(): Promise<void> {
    this.loading ??= (async () => {
      const { BridgeClient } = await import('./client');
      if (this.mode === 'off' || this.client) return;
      this.client = new BridgeClient(
        this.host,
        () => this.mode,
        (state, detail) => {
          this.state = state;
          this.detail = detail;
          this.render();
        },
        (entry) => this.logged(entry),
      );
      this.client.start();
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
    i.textContent = this.mode === 'off' ? 'Agent: off' : `Agent: ${this.mode === 'edit' ? 'edit' : 'read'} · ${connected ? 'connected' : this.state === 'replaced' ? 'other window' : 'waiting'}`;
    i.className = this.mode === 'off' ? 'off' : connected ? `connected ${this.mode}` : 'waiting';
    i.title = this.mode === 'off' ? 'Agent access is off (Agent menu to switch it on). Click for the Agent log.' : `${this.detail} Click for the Agent log.`;
    this.renderLog();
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

function button(label: string, run: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', run);
  return b;
}
