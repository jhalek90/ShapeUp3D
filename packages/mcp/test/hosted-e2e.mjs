// End-to-end test of the packaged bridge with a "hosted" page, in headless Chrome. Not part
// of `npm test` (needs a browser, a production build and playwright-core). Recipe:
//
//   npm run build && npm run pack:mcp
//   mkdir <scratch> && cd <scratch> && npm init -y
//   npm install <repo>/packages/mcp/shapeup3d-mcp-<version>.tgz playwright-core
//   node <repo>/packages/mcp/test/hosted-e2e.mjs <scratch>
//
// It starts the INSTALLED package (from <scratch>/node_modules, not the repo source) as a
// stdio MCP server on port 5193 with --allow-origin http://localhost:5201, serves dist/
// on 5201 (the "hosted" origin) and the dev server on 5199 (an origin NOT allowed), then:
// pairs the 5201 page through Agent > Connect to local agent (a wrong code first), drives
// get_status / get_model_summary / draw_rectangle over MCP, and checks that the 5199
// page is refused even with the right code. Screenshots go to <scratch>/shots.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const scratch = resolve(process.argv[2] ?? '.');
const repo = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const { chromium } = createRequire(join(scratch, 'package.json'))('playwright-core');
const BRIDGE = join(scratch, 'node_modules', 'shapeup3d-mcp', 'dist', 'shapeup3d-mcp.mjs');
const VITE = join(repo, 'node_modules', 'vite', 'bin', 'vite.js');
const PORT = 5193;
const HOSTED = 'http://localhost:5201';
const OTHER = 'http://localhost:5199';
const shots = join(scratch, 'shots');
mkdirSync(shots, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const children = [];
function serve(args, readyText) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [VITE, ...args], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(p);
    let out = '';
    const timer = setTimeout(() => rej(new Error(`server did not start: ${out}`)), 30_000);
    const on = (d) => {
      out += d;
      if (out.includes(readyText)) {
        clearTimeout(timer);
        res(p);
      }
    };
    p.stdout.on('data', on);
    p.stderr.on('data', on);
  });
}

// Dev server on 5199 from the worktree: allow the linked node_modules, keep its cache here.
const devConfig = join(scratch, 'vite.e2e.config.mjs');
writeFileSync(devConfig, `export default { root: ${JSON.stringify(repo)}, cacheDir: ${JSON.stringify(join(scratch, 'vite-cache'))}, server: { fs: { allow: ['D:/projects', ${JSON.stringify(repo)}] } } };\n`);

let client;
let browser;
try {
  await serve(['preview', '--port', '5201', '--strictPort', '--host', 'localhost'], '5201');
  await serve(['--config', devConfig, '--port', '5199', '--strictPort', '--host', 'localhost'], '5199');

  // The installed package as an MCP server, the way an agent starts it.
  let stderr = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: [BRIDGE, '--port', String(PORT), '--allow-origin', HOSTED], cwd: scratch, stderr: 'pipe' });
  transport.stderr?.on('data', (d) => (stderr += d));
  client = new Client({ name: 'e2e', version: '1' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.find((c) => c.type === 'text')?.text ?? '';
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: !!r.isError, data };
  };
  await new Promise((r) => setTimeout(r, 300));
  const info = (await call('pairing_info')).data;
  const code = info.code;
  check('pairing_info gives an 8-char code', /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(code ?? ''), code);
  check('the code is printed on stderr', stderr.includes(`Pairing code: ${code}`));
  check('allowlist has the hosted origin', info.allowed_origins.includes(HOSTED), info.allowed_origins.join(' '));
  const before = (await call('get_status')).data;
  check('get_status before pairing: not connected, with the code', before.connected === false && before.pairing_code === code);

  // Chrome, never msedge: Windows keeps every headless Edge tab as a dead Alt-Tab entry
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(HOSTED);
  await page.waitForSelector('text=Agent ▾');

  const openDialog = async (p) => {
    await p.click('text=Agent ▾');
    await p.click('text=Connect to Local Agent…');
    await p.waitForSelector('#agent-connect');
  };
  const statusText = (p) => p.textContent('.agent-connect-status');
  const waitStatus = async (p, re) => {
    for (let i = 0; i < 50; i++) {
      const t = (await statusText(p)) ?? '';
      if (re.test(t)) return t;
      await p.waitForTimeout(100);
    }
    return (await statusText(p)) ?? '';
  };

  await openDialog(page);
  await page.fill('#agent-port', String(PORT));
  await page.selectOption('#agent-mode', 'edit');
  await page.fill('#agent-code', 'AAAA-AAAA');
  await page.click('.agent-connect .dialog-btn.primary');
  const wrong = await waitStatus(page, /Wrong pairing code/);
  check('a wrong code is refused', /Wrong pairing code/.test(wrong), wrong);
  await page.screenshot({ path: join(shots, 'wrong-code.png') });

  await page.fill('#agent-code', code.toLowerCase());
  await page.click('.agent-connect .dialog-btn.primary');
  const ok = await waitStatus(page, /Connected/);
  check('the right code (typed in lower case) pairs', /Connected to the agent bridge on port 5193/.test(ok), ok);
  check('the code is not stored', !(await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).includes(code.replace('-', '')));
  check('the port is remembered', (await page.evaluate(() => localStorage.getItem('shapeup3d.agentPort'))) === String(PORT));
  await page.screenshot({ path: join(shots, 'connected.png') });

  const st = (await call('get_status')).data;
  check('get_status: connected, read + edit', st.connected === true && st.access === 'read + edit', JSON.stringify({ connected: st.connected, access: st.access }));
  const sum0 = (await call('get_model_summary')).data;
  check('get_model_summary works', typeof sum0?.total?.faces === 'number', `faces ${sum0?.total?.faces}`);
  const rect = await call('draw_rectangle', { corner: [0, 0, 0], width: 40, height: 25 });
  check('draw_rectangle makes a face', !rect.isError && rect.data.created?.faces?.length === 1, rect.isError ? rect.data : rect.data.message);
  const sum1 = (await call('get_model_summary')).data;
  check('the page model changed', sum1.total.faces === sum0.total.faces + 1);
  const indicator = await page.textContent('#agent-indicator');
  check('indicator shows connected', /edit · connected/.test(indicator ?? ''), indicator);
  await page.click('.agent-connect button:text-is("Close")');
  await page.click('#agent-indicator'); // Agent log
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, 'drawn-and-log.png') });

  // Another origin, not on the allowlist: refused even with the right code.
  const other = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await other.goto(OTHER);
  await other.waitForSelector('text=Agent ▾', { timeout: 60_000 });
  await openDialog(other);
  await other.fill('#agent-port', String(PORT));
  await other.fill('#agent-code', code);
  await other.click('.agent-connect .dialog-btn.primary');
  const refused = await waitStatus(other, /not allowed/);
  check('a page from a disallowed origin is refused', /localhost:5199\) is not allowed/.test(refused), refused);
  check('the refusal is logged by the bridge', stderr.includes(`refused page from ${OTHER}`));
  await other.screenshot({ path: join(shots, 'origin-refused.png') });
  check('the paired page stays connected', (await call('get_status')).data.connected === true);

  // Disconnect in the hosted page.
  await page.click('text=Agent ▾');
  await page.click('text=Stop Agent');
  await page.waitForTimeout(300);
  check('Stop agent disconnects', (await call('get_status')).data.connected === false);
  check('no page errors', errors.length === 0, errors.join('; '));
} catch (err) {
  check('run', false, err.stack ?? String(err));
} finally {
  await browser?.close();
  await client?.close();
  for (const c of children) c.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed. Screenshots: ${shots}`);
process.exit(failed ? 1 : 0);
