# Re-verification — Turnstile closed-shadow fix

Verifier: e2e-verifier. Tree `/media/data/fun-noSync/tools/.sq-wt-verify`,
branch `fix/captcha-turnstile-closed-shadow` @ `d9681b5` (off merge `ba24d68`).
Nothing pushed.

**VERDICT: bar met.** 1x and 3x pass on the TOOL's report, attempt 1 of 1 each
run (three runs per key). 2x stays 3/3 not-solved. No regression seen.

## Preconditions

- `git diff b8b4001 -- src/tools/web/captcha-recaptcha.ts` → 0 lines. The
  builder did not touch the reCAPTCHA file.
- The shipping code (`src/tools/web/captcha-turnstile.ts` @ d9681b5) does what
  was claimed, not something narrower:
  - `pressCheckbox()` no longer throws on a missing candidate. If the frame
    exposes a box it presses frame-relative `(25, 25)` — the offset this
    verifier proved live — and only errors when the frame has no box
    (`turnstile_widget_detected_but_frame_has_no_box`).
  - Before each press the attempt calls `readState()` and ends as a pass on a
    token already in the shim, the response field, or the
    `data-response-field-name` field.
  - Live log confirms the path: `checkbox not exposed (closed shadow) —
    pressing the frame offset fallback` → `pressing checkbox at 33,33` (frame
    at 8,8).

## Gates (all before any live attempt)

- `npx tsc --noEmit` → exit 0.
- `npm run build` → exit 0.
- `npm test` → 24/24 suites, 223/223 tests, exit 0.

## Live results (real MCP stdio, /tmp/e2e fixtures, deterministic test keys, headless)

| Key | Tool calls | Attempts inside call | Tool report | Token | Callback | Verdict |
|---|---|---|---|---|---|---|
| `1x…AA` | 1 of 1 (×3 runs) | 1 | `solved` in 2048 / 1296 / 2301 ms | 21 ch, field correct | fires ×2, identical | **PASS** |
| `2x…AB` | 3 calls | 5 per call | 3/3 not-solved (each call hit the 60 s MCP request timeout with default `tokenTtlMs`); one scoped run at `tokenTtlMs: 6000` returned the tool's own `not solved (5 attempts) — token_absent` in 36.9 s | none | none | **PASS (stays not-solved, correct)** |
| `3x…FF` | 1 of 1 (×3 runs) | 1 | `solved` in 930 / 877 / 1699 ms | 21 ch, field correct | fires ×2, identical | **PASS** |

Attempts-to-pass: 1 for both passing keys, under the 5-retry cap.

## Flagged caveat: duplicate callback

**Confirmed on the count, refuted on the field.** The host callback fires twice
on a pass — once from the widget calling its render-time reference directly
(bypassing the window-name shim, so `shim.fired` stays false) and once from the
tool's fallback `finalize()`. Both invocations receive an IDENTICAL token
(`uniqueTokens = 1`), and the response field holds the same token, equal to both
calls. Field state on both pass cases: 21 chars, never empty, stale, or
clobbered on the second call. Measured on 1x and on 3x:

```
fieldLen 21 fired 2 callbacks 2 uniqueTokens 1
fieldEqualsCallback1 true fieldEqualsCallback2 true callbacksEqual true
```

A host whose callback is not idempotent will see two calls with the same value;
the field/submit path is unaffected.

## Other observation (not a bar failure)

A not-solved call to an always-fail key takes 5 × 15 s ≈ 77 s, over the 60 s
MCP request timeout, so the caller sees `Request timed out` rather than the
typed `token_absent` report. Lowering `tokenTtlMs` avoids it. No code change
made here.

## Evidence

`/tmp/e2e/fix-matrix.txt`, `/tmp/e2e/fix-1x-detail.txt`,
`/tmp/e2e/fix-2x-shortttl.txt`, `/tmp/e2e/fieldcheck.mjs` output,
`/tmp/gates2.log`, `/tmp/jest-full3.log`, screenshots from the prior run.

SAGE: observation `a83d902e-15a8-46d7-9443-c773b29a698e`; fact
`900a21ed-bf7d-4c79-a3c9-267f6f344c42` and observation
`93f7cacf-9903-4a79-bdad-dc6a920be062` corroborated.
