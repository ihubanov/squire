/**
 * Tool to get the current page URL in Playwright sessions
 */
import type { ContentResult, FastMCP } from 'fastmcp';
import { z } from 'zod';
import {
  autoAttachPlaywrightDriver,
  noDriverError,
} from '../../auto-attach.js';

export default function getUrl(server: FastMCP): void {
  server.addTool({
    name: 'playwright_get_url',
    description:
      'Get the URL and title of the AI\'s currently active tab in the real browser. Useful after a navigation or a click that may have triggered a redirect. With no web session yet it attaches to the browser the user already has open (like create_session(platform:"web", attach:"auto")) instead of failing.',
    parameters: z.object({}),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
    },
    execute: async (): Promise<ContentResult> => {
      const attached = await autoAttachPlaywrightDriver();
      const driver = attached.driver;
      if (!driver) {
        throw noDriverError(attached.why, attached.fix);
      }

      try {
        const url = driver.page.url();
        const title = await driver.page.title();
        return {
          content: [
            {
              type: 'text',
              text: `URL: ${url}\nTitle: ${title}${attached.note ? `\n\n${attached.note}` : ''}`,
            },
          ],
        };
      } catch (err: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to get URL. Error: ${err.toString()}`,
            },
          ],
        };
      }
    },
  });
}
