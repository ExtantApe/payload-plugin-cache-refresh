# Test audit

Kept by this repo's owning session, per `~/Code/CLAUDE.md`, "Test self-audits". Newest first.

## 2026-12-13: 14-day check

Nothing in `src/` or `test/` changed since the last entry, which covered the 0.2.0 changes (allowed origins and a tag that fails to refresh). The changes since are the merge-bot workflow, the 0.2.0 changelog and README status, and package metadata. The README's status line (110 unit tests with `next/cache.js` mocked) matches the suite as last audited. Gaps added: none.

## 2026-11-28: allowed origins and a tag that fails to refresh

- Promises: a set `allowedOrigins` is the only list that counts and must hold at least one http or https address, or the plugin and `makeEndpoints` refuse to start; `Origin: null` is never accepted; an empty `serverURL` keeps the request-origin default; when a tag fails, every other tag is still tried, the reply is non-2xx with honest counts and no error text, `onRefresh` gets only the refreshed tags, nothing is warmed, and the lock and cooldown are released; the button's words are truthful for a partial or total failure; a throwing logger or a thrown non-error value never changes the outcome.
- Covered: `test/cache-refresh.test.ts` ("allowed origins", "a tag that fails to refresh") and `test/button-text.test.ts` (the button's words, through the exported `replyMessage`), plus the groups for a throwing logger and for thrown values that are not errors. 110 tests in all.
- Gaps skipped (and why): the button still has no render test (no DOM setup); its words are now a pure function with tests, and the live region is unchanged. A real `revalidateTag` throwing needs a Next.js app.

## 2026-11-22: the review blockers (same-site check, warm paths, lock, deadline)

- Promises: a refresh is refused from another site, after sign-in and rules still answer 401 and 403 first; only one refresh runs at a time, the lock is released when one fails, and a refused press doesn't count toward the cooldown; warming fetches only paths on the configured origin, refuses slash-backslash and protocol-relative tricks, and never follows a redirect off site; warming stops at its deadline and says what it skipped.
- Covered: `test/cache-refresh.test.ts` for each, including the table of refused cross-site attempts and of bad warm paths.
- Gaps skipped (and why): the release workflow is plumbing, checked by the release itself.

## 2026-11-20: first audit (core)

- Promises: 401 signed out, 403 not allowed, fail closed on a throwing rule, confirmation before any expiry, no partial expiry on a bad tag list, `onRefresh` contents, stale by default and expire as an option, changed versus everything, warming never fails the refresh, warm paths stay on the host's base.
- Covered: all of the above, in `test/cache-refresh.test.ts` (32 tests, `next/cache` mocked).
- Gaps skipped (and why): the button component has no render test, because there is no DOM test setup yet and the endpoint holds every rule; the real `revalidateTag` needs a Next.js app. Both are listed as not tested in the changelog and README.


## 2026-11-19: first audit (starter kit)

- Promises: none yet.
- Covered: none yet.
- Gaps added: none.
- Gaps skipped (and why): none.

## 2026-12-13: focus ring color

The button's focus ring was a fixed orange. It now follows the host's variable, then the admin's text color.

**Gap added:** `test/focus-color.test.ts` checks the three-step chain in the styles.

**Skipped:** how the ring looks in a real admin, light and dark.
