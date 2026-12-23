/**
 * Auto-attach for the read-only web tools.
 *
 * playwright_list_tabs and playwright_get_url are usually the first calls a
 * model makes when it wants to know what the user is looking at. Without a
 * session they bounced off NO_SESSION_FIX, had to make a detour through
 * create_session(platform:"web", attach:"auto"), and only then read the tabs.
 * These tools now attach on demand to the browser the user already has open,
 * so "what tabs are open?" is one call.
 *
 * The attach is the same required attach create_session does with
 * attach:"auto": it never falls back to a detached browser, so a failed
 * attach is reported rather than silently opening a window the user is not
 * looking at.
 */
import type { PlaywrightDriver } from './playwright-adapter.js';
import {
  NO_SESSION_FIX,
  getDriver,
  isPlaywrightDriverSession,
} from './session-store.js';
import { currentConnectionId } from './connection-context.js';

/**
 * Whether auto-attach is disabled on this transport.
 *
 * httpStream is a shared server: every client's tool calls run in one process.
 * Auto-attaching to "the browser the user already has open" there would hand
 * any client's list_tabs the operator's own Chrome, and on a stateless server
 * the next request could not even reuse the session that was created. Auto-
 * attach is for the single-client transports (stdio: the Claude plugin, Codex)
 * only; shared httpStream gets the NO_SESSION_FIX error instead.
 */
export function autoAttachDisabled(): boolean {
  return process.argv.includes('--httpStream');
}

/**
 * The active Playwright driver for the calling connection, or undefined.
 * Unlike autoAttachPlaywrightDriver this never attaches anything, so a caller
 * that can still answer without a browser does not force a connect.
 */
export function activePlaywrightDriver(): PlaywrightDriver | undefined {
  const driver = getDriver();
  return driver && isPlaywrightDriverSession(driver) ? driver : undefined;
}

export interface AutoAttachResult {
  /** The web driver to use; undefined when no browser could be attached. */
  driver?: PlaywrightDriver;
  /** True when this call attached on demand (the caller sent no session). */
  created: boolean;
  /** One-line note for the tool's reply when a session was created on demand. */
  note: string;
  /** Why no browser could be attached, when driver is undefined. */
  why?: string;
  /** Explicit error message to throw instead of the generic "why" text. */
  fix?: string;
}

/**
 * One attach attempt in flight per connection, so two calls at once make one
 * connection (one Allow prompt) instead of racing two creates. Keyed by
 * connection: a session is owned by the connection that created it, so two
 * different clients must never be handed the same in-flight attach.
 */
const pending = new Map<string, Promise<PlaywrightDriver | string>>();

/**
 * The active web driver, attaching to the user's already-open browser (the
 * same thing create_session(platform:"web", attach:"auto") does) when the
 * calling connection has no web session yet.
 */
export async function autoAttachPlaywrightDriver(): Promise<AutoAttachResult> {
  const existing = activePlaywrightDriver();
  if (existing) {
    return { driver: existing, created: false, note: '' };
  }
  // A shared httpStream server must not attach to the user's already-open
  // browser: any client's call would land on the operator's own Chrome, and on
  // a stateless server the created session cannot even be reused by the next
  // request. Only the single-client transports (stdio: the Claude plugin,
  // Codex) auto-attach; shared httpStream gets the explicit no-session fix.
  if (autoAttachDisabled()) {
    return { created: false, note: '', fix: NO_SESSION_FIX };
  }
  // A non-web session (Android/iOS) is active: attaching a browser would
  // silently repoint the caller's active session at a browser it did not ask
  // for. Leave that to create_session; the caller can create a web session
  // explicitly (create_session switches the active session anyway).
  if (getDriver()) {
    return {
      created: false,
      note: '',
      why: 'the active session is not a web session (it is a device/app session)',
    };
  }

  const key = currentConnectionId();
  let attempt = pending.get(key);
  if (!attempt) {
    attempt = import('./tools/session/create-session.js')
      .then(({ openWebSession }) => openWebSession({ attach: 'auto' }))
      .then((session) => {
        const driver = session.driver;
        if (!isPlaywrightDriverSession(driver)) {
          return 'the session created was not a Playwright one';
        }
        return driver;
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        return message.split('\n')[0] || 'attach failed';
      })
      .finally(() => {
        pending.delete(key);
      });
    pending.set(key, attempt);
  }

  const result = await attempt;
  if (typeof result === 'string') {
    return { created: false, note: '', why: result };
  }
  return {
    driver: result,
    created: true,
    note:
      'No web session was open, so this call attached to the browser you already have open ' +
      `(create_session(platform:"web", attach:"auto")). ${
        result.attachedToUserBrowser
          ? "You are now driving the real browser - the user's tabs. Read-only listing is safe; ask before changing a tab you did not open."
          : "This is NOT the user's browser."
      } This session stays active: reuse it, and call delete_session when the task is done.`,
  };
}

/** The error a read-only web tool throws when it still has no browser. */
export function noDriverError(why: string | undefined, fix?: string): Error {
  return new Error(
    fix ??
      (why
        ? `No web session was open, and attaching to the user's browser failed: ${why}`
        : 'No web session was open, and no browser with remote debugging was found. ' +
          'Turn on chrome://inspect/#remote-debugging ("Allow remote debugging for this browser instance") and retry, ' +
          'or call create_session(platform="web", attach="auto").')
  );
}
