import { describe, expect, it } from 'vitest';
import { PROTOCOL as BRIDGE_PROTOCOL } from '../../packages/mcp/src/protocol.mjs';
import { checkAccess, decodeMessage, encodeMessage, MAX_CALL_BYTES, PROTOCOL, protocolMismatch } from './protocol';

describe('agent bridge protocol', () => {
  it('decodes calls and control messages', () => {
    expect(decodeMessage('{"t":"call","id":3,"tool":"get_status","args":{"x":1}}')).toEqual({ t: 'call', id: 3, tool: 'get_status', args: { x: 1 } });
    expect(decodeMessage('{"t":"call","id":3,"tool":"get_status"}')).toEqual({ t: 'call', id: 3, tool: 'get_status', args: {} });
    expect(decodeMessage('{"t":"welcome","protocol":1}')).toEqual({ t: 'welcome', protocol: 1, version: '' });
    expect(decodeMessage('{"t":"welcome","protocol":1,"version":"1.0.0","session":"ab"}')).toEqual({ t: 'welcome', protocol: 1, version: '1.0.0', session: 'ab' });
    expect(decodeMessage('{"t":"bye","reason":"x"}')).toEqual({ t: 'bye', code: '', reason: 'x' });
    expect(decodeMessage('{"t":"bye","code":"bad_code","reason":"x"}')).toEqual({ t: 'bye', code: 'bad_code', reason: 'x' });
  });

  it('speaks the same protocol as the shapeup3d-mcp package, and explains a mismatch', () => {
    expect(PROTOCOL).toBe(BRIDGE_PROTOCOL);
    expect(protocolMismatch(PROTOCOL)).toBeNull();
    expect(protocolMismatch(PROTOCOL - 1)).toMatch(/npx shapeup3d-mcp@latest/);
    expect(protocolMismatch(PROTOCOL + 1)).toMatch(/Reload the page/);
    expect(protocolMismatch(NaN)).toMatch(/npx shapeup3d-mcp@latest/);
  });

  it('drops malformed and oversized messages', () => {
    expect(decodeMessage('not json')).toBeNull();
    expect(decodeMessage('[1,2]')).toBeNull();
    expect(decodeMessage('{"t":"call","id":"1","tool":"x"}')).toBeNull();
    expect(decodeMessage('{"t":"call","id":1,"tool":"x","args":[1]}')).toBeNull();
    expect(decodeMessage('{"t":"eval","code":"alert(1)"}')).toBeNull();
    expect(decodeMessage(new ArrayBuffer(8))).toBeNull();
    const big = JSON.stringify({ t: 'call', id: 1, tool: 'draw_line', args: { pad: 'x'.repeat(MAX_CALL_BYTES) } });
    expect(decodeMessage(big)).toBeNull();
  });

  it('encodes results as JSON', () => {
    expect(JSON.parse(encodeMessage({ t: 'result', id: 1, ok: false, error: 'no' }))).toEqual({ t: 'result', id: 1, ok: false, error: 'no' });
  });

  it('gates tools by access mode', () => {
    expect(checkAccess('get_selection', 'read')).toBeNull();
    expect(checkAccess('get_selection', 'edit')).toBeNull();
    expect(checkAccess('push_pull', 'edit')).toBeNull();
    expect(checkAccess('push_pull', 'read')).toMatch(/Read only/);
    expect(checkAccess('get_status', 'off')).toMatch(/off/);
    expect(checkAccess('run_tool_script', 'edit')).toBe('Unknown tool run_tool_script.');
  });
});
