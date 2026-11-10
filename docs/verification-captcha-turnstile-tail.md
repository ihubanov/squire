# Verification — closing-tail token capture (16d2fec)

Verifier: e2e-verifier. Tree `/media/data/fun-noSync/tools/.sq-wt-verify` on
`fix/captcha-turnstile-closed-shadow` @ `16d2fec` (on top of `9509c18` and the
three prior commits). Nothing pushed.

**VERDICT: PASS.** The false not-solved on a low-budget bailout is fixed; the
token that lands after the last poll is now captured and reported solved. No
regression on the fail path or the fast path.

## 1. Diff (`git diff 9509c18 16d2fec`)

Narrow and matching the claim:

- Post-poll: the formerly error-only read now keeps a token
  (`if (state?.token) token = state.token`), and only classifies error text when
  there is none.
- After the loop: if there is still no token and a frame exists, one bounded
  read — `sleep(Math.max(0, Math.min(400, deadline - Date.now())))`, then
  `readState`, then `finalize(token)` on a hit; logs
  `token captured in the closing tail`.
- Lateness is logged: `returned <n>ms after the <maxMs>ms cap`.
- One `DELAYED` harness test; docs from `1e9f485`.
- `pressCheckbox` and `readState` have no hunks. `captcha-recaptcha.ts` remains
  0-line diff vs b8b4001.

The tail runs after the attempt loop, so it cannot start another attempt; the
guard log (`wall-clock cap reached — reporting instead of starting another
attempt`) precedes it.

## 2. Gates (before live)

- `npx tsc --noEmit` → exit 0.
- `npm run build` → exit 0.
- `npm test` → 24/24 suites, 225/225 tests, exit 0.
- `npx eslint` on both changed files → exit 0; `npx prettier --check` → clean.
- Presenter flake: `src/tests/presenter.test.ts` is untouched by the whole
  series (last change a42dd0c) and a detached worktree at base `5f0b130`
  failed it on run 1 of 4 (`presenter › guided: Back goes back in the browser
  after a step that navigated`, `locator.waitFor` timeout), passing runs 2–4.
  It also failed once in a full-suite run on the merge commit, passed 3/3 solo
  on this tree, and the suite passed here. Pre-existing timing flake, unrelated
  to captcha.

## 3. Live, defaults

| Case | Result | Times | Token |
|---|---|---|---|
| 2x…AB | 3/3 tool's own `not solved (5 attempts) — token_absent`, no timeout error | 36.3 / 37.4 / 36.2 s | none |
| 1x…AA | 3/3 pass, attempt 1 | 1.92–1.96 s | 21 ch in field, every run |
| 3x…FF | 3/3 pass, attempt 1 | 0.90–1.25 s | 21 ch in field, every run |

Callback still fires twice with the identical token on passes (unchanged).

## 4. Delayed-token probe (the previously failing maxMs-5000 scenario)

Delayed-token fixture (`/tmp/e2e/race.html`, closed shadow, token on a timer;
`maxMs: 5000`, `tokenTtlMs: 4000`). The previous build returned not_solved in
5 of 6 runs; this build:

| T (ms) | Runs | Result | Capture path |
|---|---|---|---|
| 4600 / 4800 / 5000 | 6 | 6/6 solved | post-poll retention |
| 5400 / 5600 | 4 | 4/4 solved | `token captured in the closing tail`, after `wall-clock cap reached — reporting instead of starting another attempt` |

Tail cases returned 343–895 ms after the 5000 ms cap and each logged the
overdue amount. No false not-solved in any run.

Residual: with a 5 s cap the return can trail `maxMs` by up to ~0.9 s. At the
45 s default the 60 s budget absorbs it.

## 5. Description

The double-callback caveat is still present verbatim: callback can fire twice
with the identical token; the field is never empty or clobbered; only a
non-idempotent callback needs to care.

## Evidence

`/tmp/e2e/16d-race.txt`, `/tmp/e2e/16d-race2.txt`, `/tmp/e2e/16d-2x.txt`,
`/tmp/e2e/16d-pass.txt`, `/tmp/gates4.log`, `/tmp/jest-full5.log`,
`/tmp/presenter-{1,2,3}.log`, `/tmp/e2e/raceclient.mjs`, `/tmp/e2e/race.html`.

SAGE: observation `97882249-48f2-4a6a-b839-68b8c01dc977`;
observation `ab45be89-bb0a-45a3-8e13-0e972c318090` corroborated.
