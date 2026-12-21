import { describe, expect, it } from 'vitest';
import { checkAccess, decodeMessage, encodeMessage, MAX_CALL_BYTES } from './protocol';

describe('agent bridge protocol', () => {
  it('decodes calls and control messages', () => {
    expect(decodeMessage('{"t":"call","id":3,"tool":"get_status","args":{"x":1}}')).toEqual({ t: 'call', id: 3, tool: 'get_status', args: { x: 1 } });
    expect(decodeMessage('{"t":"call","id":3,"tool":"get_status"}')).toEqual({ t: 'call', id: 3, tool: 'get_status', args: {} });
    expect(decodeMessage('{"t":"welcome","protocol":1}')).toEqual({ t: 'welcome', protocol: 1 });
    expect(decodeMessage('{"t":"bye","reason":"x"}')).toEqual({ t: 'bye', reason: 'x' });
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
