/**
 * Playwright Adapter
 *
 * Bridges Playwright's Locator/ElementHandle-based API to the UUID-based
 * element model used by the existing tool infrastructure.
 */
import type {
  Browser,
  BrowserContext,
  Page,
  ElementHandle,
  Frame,
} from 'playwright';
import { randomUUID } from 'node:crypto';

/**
 * Wraps a Playwright Browser + BrowserContext + Page into a single object
 * that can be stored in the session store alongside Appium drivers.
 *
 * Maintains an element registry that maps generated UUIDs to Playwright
 * ElementHandles so that downstream tools can reference elements the
 * same way they do with Appium's W3C element IDs.
 */
export class PlaywrightDriver {
  readonly browser: Browser;
  readonly context: BrowserContext;
  private _page: Page;
  private readonly elements = new Map<string, ElementHandle>();
  /**
   * Stable per-tab ids. Playwright exposes no public stable Page id, and tab
   * *indices* shift whenever a tab opens or closes — unusable when several
   * agents address tabs concurrently. We assign our own id lazily, keyed by
   * the Page object (stable for the page's lifetime), so a tab can be named
   * and driven directly without depending on the single "active page" pointer.
   */
  private readonly pageIds = new WeakMap<Page, string>();
  /**
   * True when this driver is attached (over CDP) to a browser the user is
   * also using. In that mode the context is the user's OWN default context
   * and its pages are the user's real tabs — teardown must not close them.
   */
  readonly attachedToUserBrowser: boolean;
  /** Set by whoever created the session; undoes its browser listeners. */
  onDelete?: () => void;

  constructor(
    browser: Browser,
    context: BrowserContext,
    page: Page,
    attachedToUserBrowser = false
  ) {
    this.browser = browser;
    this.context = context;
    this._page = page;
    this.attachedToUserBrowser = attachedToUserBrowser;
  }

  get page(): Page {
    return this._page;
  }

  /** Switch the active page (tab). */
  setPage(page: Page): void {
    this._page = page;
  }

  // ── Stable tab addressing ───────────────────────────────────────

  /**
   * Stable id for a tab, assigned on first sight and stable for the page's
   * life. Lets tools target a specific background tab directly instead of
   * mutating the shared active-page pointer — the primitive that makes
   * concurrent, per-tab driving safe.
   */
  getTabId(page: Page): string {
    let id = this.pageIds.get(page);
    if (!id) {
      id = `tab-${randomUUID().slice(0, 8)}`;
      this.pageIds.set(page, id);
    }
    return id;
  }

  /** Resolve a stable tab id to a live Page in this context, or undefined. */
  resolvePage(tabId: string): Page | undefined {
    for (const p of this.context.pages()) {
      if (this.getTabId(p) === tabId) {
        return p;
      }
    }
    return undefined;
  }

  /** Live tabs with their stable ids, current url, and which is AI-active. */
  listTabs(): { id: string; url: string; active: boolean }[] {
    const active = this._page;
    return this.context.pages().map((p) => ({
      id: this.getTabId(p),
      url: p.url(),
      active: p === active,
    }));
  }

  /**
   * Every page target in the browser, straight from CDP, whether or not
   * Playwright managed to initialise it.
   *
   * `context.pages()` is lossy in an attached browser: a tab Chrome has
   * frozen accepts `Target.attachToTarget` but never answers the
   * renderer-level init (`Runtime.enable` / `runIfWaitingForDebugger`), so
   * connectOverCDP drops it and the tab vanishes from `pages()` entirely.
   * `Target.getTargets` returns titles and URLs for those tabs without
   * attaching, so listing from it is complete where `pages()` is not.
   * Tabs Playwright did initialise keep their stable id (`page` set);
   * the rest are listed with `page: undefined` and are not drivable.
   */
  async listTargets(): Promise<
    {
      id?: string;
      title?: string;
      url: string;
      contextId?: string;
      page?: Page;
    }[]
  > {
    const session = await this.browser.newBrowserCDPSession();
    try {
      const { targetInfos } = (await session.send('Target.getTargets')) as {
        targetInfos: {
          type: string;
          title?: string;
          url: string;
          browserContextId?: string;
        }[];
      };
      const byUrl = new Map<string, Page[]>();
      for (const p of this.context.pages()) {
        const list = byUrl.get(p.url()) ?? [];
        list.push(p);
        byUrl.set(p.url(), list);
      }
      return targetInfos
        .filter((t) => t.type === 'page')
        .map((t) => {
          // Claim a live handle only if a page with this URL is still
          // unused, so two tabs on one URL keep distinct handles.
          const page = byUrl.get(t.url)?.shift();
          return {
            id: page ? this.getTabId(page) : undefined,
            title: t.title,
            url: t.url,
            contextId: t.browserContextId,
            page,
          };
        });
    } finally {
      await session.detach().catch(() => {});
    }
  }

  // ── Frame access ────────────────────────────────────────────────

  /**
   * Frames of a page with a stable index (0 is always the main frame).
   * Cross-origin frames are included: Playwright resolves out-of-process
   * frames over CDP, which is the only way to reach inside a captcha
   * widget (its iframe belongs to another origin, so page JS cannot).
   */
  listFrames(
    page: Page
  ): { index: number; url: string; name: string; main: boolean }[] {
    const main = page.mainFrame();
    return page.frames().map((f, index) => ({
      index,
      url: f.url(),
      name: f.name(),
      main: f === main,
    }));
  }

  /**
   * Resolve a frame target: "main", a numeric index from listFrames, or a
   * case-insensitive substring of the frame's URL or name. Errors list the
   * available frames so a miss is self-correcting.
   */
  resolveFrame(page: Page, target: string | number): Frame {
    const frames = page.frames();
    if (target === 'main' || target === '') {
      return page.mainFrame();
    }
    if (typeof target === 'number' || /^\d+$/.test(String(target))) {
      const index = Number(target);
      const frame = frames[index];
      if (!frame) {
        throw new Error(
          `No frame at index ${index}. Available frames:\n${this.describeFrames(page)}`
        );
      }
      return frame;
    }
    const needle = String(target).toLowerCase();
    const matches = frames.filter(
      (f) =>
        (f.url() && f.url().toLowerCase().includes(needle)) ||
        (f.name() && f.name().toLowerCase().includes(needle))
    );
    if (matches.length === 0) {
      throw new Error(
        `No frame matching "${target}". Available frames:\n${this.describeFrames(page)}`
      );
    }
    if (matches.length > 1 && matches[0] !== page.mainFrame()) {
      throw new Error(
        `"${target}" matches ${matches.length} frames — use a more specific substring or an index:\n${this.describeFrames(page)}`
      );
    }
    return matches[0];
  }

  private describeFrames(page: Page): string {
    return this.listFrames(page)
      .map(
        (f) =>
          `  [${f.index}]${f.main ? ' (main)' : ''} ${f.name ? `${f.name} ` : ''}${f.url || 'about:blank'}`
      )
      .join('\n');
  }

  // ── Element Registry ────────────────────────────────────────────

  /** Register an ElementHandle and return a UUID for it. */
  registerElement(handle: ElementHandle): string {
    const uuid = randomUUID();
    this.elements.set(uuid, handle);
    return uuid;
  }

  /** Look up a previously registered ElementHandle by UUID. */
  getElement(uuid: string): ElementHandle | undefined {
    return this.elements.get(uuid);
  }

  /** Require an element handle or throw. */
  requireElement(uuid: string): ElementHandle {
    const el = this.elements.get(uuid);
    if (!el) {
      throw new Error(
        `Element with UUID "${uuid}" not found. It may have been removed from the DOM or the page navigated away.`
      );
    }
    return el;
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  /** Clean up: close context and browser. */
  async deleteSession(): Promise<void> {
    this.elements.clear();
    this.onDelete?.();
    if (this.attachedToUserBrowser) {
      // Never close `context`: it holds the user's real tabs. The shared
      // connection is released by onDelete (set in create-session.ts).
      return;
    }
    await this.context.close();
    await this.browser.close();
  }

  // ── Element Operations (Appium-compatible surface) ──────────────

  async findElement(
    strategy: string,
    selector: string
  ): Promise<Record<string, string>> {
    let pwSelector: string;

    switch (strategy) {
      case 'css selector':
        pwSelector = selector;
        break;
      case 'xpath':
        pwSelector = `xpath=${selector}`;
        break;
      case 'id':
        pwSelector = `#${selector}`;
        break;
      case 'name':
        pwSelector = `[name="${selector}"]`;
        break;
      case 'class name':
        pwSelector = `.${selector}`;
        break;
      case 'tag name':
        pwSelector = selector;
        break;
      case 'text':
        pwSelector = `text=${selector}`;
        break;
      case 'accessibility id':
      case 'role':
        pwSelector = `[aria-label="${selector}"]`;
        break;
      case 'data-testid':
      case 'test id':
        pwSelector = `[data-testid="${selector}"]`;
        break;
      case 'placeholder':
        pwSelector = `[placeholder="${selector}"]`;
        break;
      default:
        // Treat unknown strategies as CSS selectors
        pwSelector = selector;
    }

    const handle = await this._page.waitForSelector(pwSelector, {
      timeout: 10000,
    });
    if (!handle) {
      throw new Error(
        `Element not found with strategy "${strategy}" and selector "${selector}"`
      );
    }

    const uuid = this.registerElement(handle);
    return { 'element-6066-11e4-a52e-4f735466cecf': uuid };
  }
}
