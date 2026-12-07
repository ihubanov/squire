# Roadmap — Firefox driver support

Status: **open, unscheduled** — raised by a peer ops session that needed to drive the
user's already-logged-in Firefox. Research only; nothing implemented.

## Use case

Attach to a user's **already-running, logged-in** browser and read (optionally
modify) outgoing request headers, so a session can lift an auth token or act in an
authenticated context **without the user pasting a secret into chat**. Today that
works only on Chromium (raw CDP); Firefox is the gap.

## Current state in the tree (assessed, not implemented)

| #   | Capability                                 | Verdict                                                                                                                                                         |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Attach to a running Firefox                | **NET-NEW** — `create-session.ts:508` gates attach on `browserType === 'chromium'`; `:634-642` warns/throws for Firefox; `cdp-required.test.ts:138-143,212-225` assert it. Playwright's `connectOverCDP` rejects Firefox. |
| 2   | WebDriver BiDi transport                   | **NET-NEW on our side** — Playwright 1.65 ships `BidiFirefox` but only via channel `moz-firefox*`; Squire rejects `channel`/`executablePath` for non-Chromium (`create-session.ts:697-701`), so `firefox.launch()` uses the legacy juggler pipe. |
| 3   | Snap/AppArmor handling                     | **PARTIAL** — Playwright unsets `SNAP_NAME`/`SNAP_INSTANCE_NAME`; we launch the bundled Firefox, never `/snap/bin/firefox`. No snap handling in Squire.            |
| 4   | Outgoing request-header capture/modify     | **NET-NEW for BOTH engines** — no `Network.`, `Fetch.enable`, `setExtraHTTPHeaders`, or `context.route` anywhere; the CDP relay is a dumb pipe (`cdp-proxy.ts:172-199`). |
| 5   | `--firefox-profile` reuse                  | **PARTIAL/accidental** — Playwright forwards `--profile <userDataDir>` and `create-session.ts:712-754` passes `userDataDir` for any engine despite a "Chromium-family only" comment; bundle-only, and `-no-remote` forces closing the user's FF. |

## Priority

- **Unblockers:** #1 (attach to running Firefox) + #4 (header capture). Note that #4
  is independently valuable on Chromium too — a header-capable network layer is not
  Firefox-specific.
- **Substrate:** BiDi (legacy CDP is removed in recent Firefox). Raw BiDi exposes
  `network.beforeRequestSent`; Playwright's wrapper may hide it, so this is a design
  choice.
- **Follow-on / sharp edge:** attaching to a _running_ snap Firefox (non-snap binary
  or profile-copy) — scope after #1+#4 land against a bundled/non-snap Firefox.

## Acceptance sketch

- A Firefox session can attach to a browser URL without going through the launch
  path, reusing the live profile and cookies.
- Outgoing request headers are observable and modifiable on both Chromium and
  Firefox; an `Authorization: Bearer` header can be read off a live XHR.
- No regression to the existing Chromium attach path.
