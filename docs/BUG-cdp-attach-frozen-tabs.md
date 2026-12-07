# Bug report — CDP attach silently drops frozen tabs from `list_tabs`

Status: **confirmed, root cause identified, not patched.** Evidence gathered against the
operator's live Chrome 158.0.8127.88 via the `chrome://inspect/#remote-debugging` toggle
(port 33091, resolved from `DevToolsActivePort`). Read-only probing; no tab was navigated.

## Symptom

After a successful CDP attach, `playwright_list_tabs` lists a subset of the open tabs —
6 of 16 in the reported session. The operator has 16 page targets.

## The reported cause is wrong

The report blamed "each Chrome profile is a separate context, and the code reads
`contexts()[0]`". Ground truth disagrees on both counts:

- **All 16 page targets share ONE `browserContextId`.** `Target.getTargets` reports a
  single distinct context, and `Browser.getWindowForTarget` reports a single window. There
  is nothing to enumerate across contexts — `contexts()[0]` is not losing anything.
- **Only one profile is open, not eleven.** Eleven profile directories exist on disk
  (`Profile 1,2,3,4,5,9,10,12,14,15, Default`), but `Local State` →
  `profile.last_active_profiles` lists a single entry (`Profile 12`, name `IFS-gmail`).
  So `openProfileNames()` returns one name and `countProfiles()` returns 1; the
  `labels.size > 1` grouping path in `tabs.ts:341` correctly stays off. Chrome multiplexes
  profiles into one CDP context in this build.

Grouping tabs by profile is therefore still worth having for other setups, but it does
**not** fix the missing tabs.

## Root cause: frozen tabs stall Playwright's attach

All 16 targets accept `Target.attachToTarget`. The 10 that go missing then **never answer
the renderer-level initialisation** `Runtime.enable` / `Runtime.runIfWaitingForDebugger`,
and `connectOverCDP` gives up on them.

Decisive correlation — visible tab count equals target count minus stalled count:

| stalled | page targets | Playwright `pages()` |
| ------- | ------------ | -------------------- |
| 10      | 16           | 6                    |
| 4       | 16           | 12                   |

Measured directly:

- `Target.setAutoAttach{waitForDebuggerOnStart:true, flatten:true}` → **16/16**
  `Target.attachedToTarget` events. Nothing fails to attach.
- Of those, only **6/16** complete `Runtime.enable` + `Runtime.runIfWaitingForDebugger`.
  The other 10 stall and are dropped.

So the loss happens inside Playwright's page initialisation, after attach. It is not a
Squire filter, and not Playwright failing to see the target — Playwright never gets a
page object to see.

Per-domain probe on a stalled tab (`cdp-probe-domains.js`):

| domain                       | result  |
| ---------------------------- | ------- |
| `Page.getNavigationHistory`  | OK      |
| `Page.setWebLifecycleState`  | OK      |
| `Target.activateTarget`      | OK      |
| `Page.getFrameTree`          | TIMEOUT |
| `Runtime.evaluate`           | TIMEOUT |
| `DOM.getDocument`            | TIMEOUT |
| `Log.enable` / `Network.enable` | TIMEOUT |

Navigation history answers but the frame tree does not: the tab is **frozen/discarded**
(fits the memory-saving freeze, not a closed or crashed tab). The process count backs
this — 23 renderer processes exist for 16 page targets.

## Thawing is unreliable

- `Page.setWebLifecycleState('active')` alone: **0/6** thawed.
- `Target.activateTarget` then `setWebLifecycleState`: **1/7**, then 2/3 on an earlier
  run. Works sometimes, never wholesale.
- `Target.activateTarget` alone does not thaw (a heading's tab was activated yet still
  failed `Runtime.enable`).

The stalled set also **changes between runs** (samples: 10, 0, 7, 4), so this is
nondeterministic Chrome behaviour, not a fixed set of poisoned tabs.

## What a fix should do

1. **List from target metadata, not page handles.** `Target.getTargets` returns `title`
   and `url` for all 16 targets **without attaching**. `list_tabs` can therefore always
   be complete; the page-handle list is what is lossy.
2. **Use the existing stuck-target machinery instead of dropping silently.**
   `cdp-proxy.ts:224` already answers a stalled session with a
   `-32000 "tab did not respond"` error and records it in `stuckTargets`, which
   `create-session.ts:595` reports. Drive the count/marking from that rather than letting
   Playwright's silence be the signal — and keep the `(not responding)` marker in
   `tabs.ts:326`, which is the right UX.
3. Optionally attempt activate + lifecycle thaw for stalled tabs, but treat success as
   best-effort and never block the listing on it (2s per tab bound, as `tabs.ts:321`
   already does with `within()`).
4. Correct the diagnostic copy: "profiles" in the session reply implies multiple open
   profiles here, which is false. Report profiles **open** vs profiles **on disk** as
   separate numbers.

## Reproduction

1. Have a Chrome with many tabs and the remote-debugging toggle on.
2. `create_session(platform=web, cdpEndpoint="http://127.0.0.1:33091")`.
3. `playwright_list_tabs` — fewer tabs than `Target.getTargets` returns.
4. Compare against `Target.getTargets` directly; the missing ones are the frozen tabs.
