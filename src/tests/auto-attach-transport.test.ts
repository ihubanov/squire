/**
 * Auto-attach is for the single-client transports (stdio: the Claude plugin,
 * Codex) only. A shared httpStream server must never attach to "the browser
 * the user already has open" — any client's list_tabs would land on the
 * operator's own Chrome, and on a stateless server the created session cannot
 * even be reused by the next request. There the tools return NO_SESSION_FIX.
 */
import {
  describe,
  test,
  expect,
  jest,
  beforeAll,
  beforeEach,
} from '@jest/globals';

const SENTINEL = 'NO_SESSION_FIX_SENTINEL';

let activeDriver: unknown = null;
const attachCalls: unknown[] = [];

await jest.unstable_mockModule('../session-store', () => ({
  NO_SESSION_FIX: SENTINEL,
  getDriver: () => activeDriver,
  isPlaywrightDriverSession: () => true,
}));
await jest.unstable_mockModule('../tools/session/create-session', () => ({
  openWebSession: async (opts: unknown) => {
    attachCalls.push(opts);
    return { driver };
  },
}));

const { autoAttachPlaywrightDriver } = await import('../auto-attach.js');
const registerGetUrl = (await import('../tools/web/get-url.js'))
  .default as unknown as (server: unknown) => void;

const page = {
  url: () => 'https://example.com/',
  title: async () => 'Example',
};
const driver = { page };

const savedArgv = process.argv.slice();

let getUrlExecute: (args: Record<string, unknown>) => Promise<unknown>;
registerGetUrl({
  addTool: (cfg: { execute: (a: unknown, c: unknown) => Promise<unknown> }) => {
    getUrlExecute = (args) => cfg.execute(args, {});
  },
});

beforeEach(() => {
  attachCalls.length = 0;
  activeDriver = null;
  process.argv = savedArgv.filter((a) => a !== '--httpStream');
});

describe('auto-attach follows the transport', () => {
  test('stdio keeps auto-attach: list_tabs/get_url attach to the open browser', async () => {
    const r = await autoAttachPlaywrightDriver();
    expect(attachCalls).toEqual([{ attach: 'auto' }]);
    expect(r.driver).toBe(driver);
    expect(r.created).toBe(true);
    expect(r.fix).toBeUndefined();
  });

  test('httpStream gets no auto-attach: NO_SESSION_FIX instead of attaching', async () => {
    process.argv = [...savedArgv, '--httpStream'];
    const r = await autoAttachPlaywrightDriver();
    expect(r.driver).toBeUndefined();
    expect(r.created).toBe(false);
    expect(r.fix).toBe(SENTINEL);
    expect(attachCalls).toEqual([]);
  });

  test('httpStream: get_url throws NO_SESSION_FIX, never attaches', async () => {
    process.argv = [...savedArgv, '--httpStream'];
    await expect(getUrlExecute({})).rejects.toThrow(SENTINEL);
    expect(attachCalls).toEqual([]);
  });

  test('httpStream with an already-open web session still uses it', async () => {
    process.argv = [...savedArgv, '--httpStream'];
    activeDriver = driver;
    const r = await autoAttachPlaywrightDriver();
    expect(r.driver).toBe(driver);
    expect(r.created).toBe(false);
    expect(attachCalls).toEqual([]);
  });
});
