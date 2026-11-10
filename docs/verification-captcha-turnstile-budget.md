# Re-verification — Turnstile fail-path 60 s budget (9509c18)

Verifier: e2e-verifier. Tree `/media/data/fun-noSync/tools/.sq-wt-verify` on
`fix/captcha-turnstile-closed-shadow` @ `9509c18` (on top of report `0d8689f`
and fix `d9681b5`). Nothing pushed.

**VERDICT: the timing fix works; the stated bar is met.** 2x now returns the
tool's own typed not-solved in ~36 s (3/3), 1x and 3x still pass at attempt 1
with a field token (3/3 each). One residual edge was confirmed: a call can
still end `not_solved` with a token already sitting in the field when the
budget guard bails.

## 1. Diff review (`git diff d9681b5 9509c18`)

Behavioural changes are only:

- `tokenTtlMs` default `15_000` → `6_000`; `maxMs` default `90_000` → `45_000`.
- `reportReserve = 3_000`; the attempt loop now refuses to start an attempt at
  `deadline - reportReserve` and reports `timeout` instead.
- Description text: 45 s default and the double-callback / identical-token /
  field-never-clobbered caveat (confirmed present verbatim).
- New `NEVER` harness test (open shadow, 5 presses, no token) and the docs file
  from `0d8689f`.

`pressCheckbox`, the pre-press `readState` poll and the post-poll logic have no
hunks. `src/tools/web/captcha-recaptcha.ts` is still 0-line diff vs b8b4001.

## 2. Gates (before live)

- `npx tsc --noEmit` → exit 0.
- `npm run build` → exit 0.
- `npm test` → 24/24 suites, 224/224 tests, exit 0.
- `npx eslint` on both changed files → exit 0; `npx prettier --check` → clean.

## 3. Fail path at DEFAULTS (sitekey only, no TTL override)

| Run | Wall time | Tool report | Timeout error? |
|---|---|---|---|
| 2x…AB #1 | 36.2 s | `not solved (5 attempts) — token_absent` | no |
| 2x…AB #2 | 35.9 s | `not solved (5 attempts) — token_absent` | no |
| 2x…AB #3 | 35.6 s | `not solved (5 attempts) — token_absent` | no |

All three are the tool's own typed verdict, all under ~55 s. Matches the
builder's 35.6 s self-measurement.

## 4. Fast-path regression (defaults, 3 runs each)

| Key | Result | Time | Token | Callbacks |
|---|---|---|---|---|
| 1x…AA | pass, attempt 1, 3/3 | 1.99–2.09 s | 21 ch in field, every run | 2 (same token) |
| 3x…FF | pass, attempt 1, 3/3 | 1.02–1.13 s | 21 ch in field, every run | 2 (same token) |

No fast-path loss versus the previous round (1x 1.3–2.3 s, 3x 0.9–1.7 s).
Callback double-fire is unchanged and still carries the identical token.

## 5. New edge — token present but report says not_solved

The guard bails before starting another attempt and nothing re-reads the field
after the token poll: the post-poll `readState` (`captcha-turnstile.ts:683-686`)
only classifies error text and discards a token, and the guard `break` skips
any capture before `if (!token)`.

Probed with a local delayed-token fixture (`/tmp/e2e/race.html`, closed-shadow
frame, token written on a timer; `maxMs: 5000`, `tokenTtlMs: 4000–5000`):

| Run | Tool report | Call time | Token in field before return? | Lead |
|---|---|---|---|---|
| T=5000 #1 | `not solved (1 attempt) — timeout` | 5.66 s | yes | 1154 ms |
| T=5000 #2 | solved | 4.80 s | yes | 298 ms |
| T=5000 #3 | `not solved (1 attempt) — timeout` | 5.16 s | yes | 648 ms |
| T=5200–6000 (6 runs) | 5× `not solved … timeout`, 1× solved | 5.07–5.70 s | token present in all | — |

So the caller can receive a false not-solved while the gate is in fact open.
Under defaults the 45 s cap leaves ~9 s of headroom, so this only bites a token
landing in the last seconds; it is a correctness edge, not the timing bar. Also
noted: with `maxMs: 5000` the calls overran to 5.07–5.70 s — the deadline is not
enforced during the final read/report tail (absorbed by default headroom).

Suggested shape (not patched here): capture the token from the post-poll
`readState`, and do one final field read before returning not_solved.

## Evidence

`/tmp/e2e/default-2x.txt`, `/tmp/e2e/default-pass-regression.txt`,
`/tmp/e2e/race-probe3.txt`, `/tmp/e2e/race-probe4.txt`, `/tmp/gates3.log`,
`/tmp/jest-full4.log`, `/tmp/lint.log`, `/tmp/fmt.log`,
`/tmp/e2e/raceclient.mjs`, `/tmp/e2e/race.html`.

SAGE: observation `ab45be89-bb0a-45a3-8e13-0e972c318090`.
