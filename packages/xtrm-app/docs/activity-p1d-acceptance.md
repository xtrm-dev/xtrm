# Global Activity P1-D acceptance report (XTRM-1371)

Date: 2026-12-28
Status: **Evidence complete — operator approved 2026-12-28 (see Operator approval)**
Parent: Global Activity epic (XTRM-394)

The §9.3 capture matrix, §9.4/§9.5 semantics cases, §9.6 measured performance and budgets, and §9.7 keyboard/focus/accessibility checks are recorded below. Nothing here is marked verified from memory: each case is a named test or a dated capture/measurement artifact.

Synthetic volume and fixture Substrate rows are **test conditions**, not claims of history availability or complete history coverage.

## Artifacts

| Artifact | Path |
| --- | --- |
| Capture matrix (14 PNGs) | `docs/activity-p1d-captures/` |
| Capture + accessibility harness | `e2e/activity-p1d-acceptance.spec.ts` |
| Synthetic measurement raw results | `docs/activity-p1d-synthetic-measurements.json` |
| Real multi-repo live measurement raw results | `docs/activity-p1d-live-measurements.json` |
| Measurement harness | `scripts/activity-p1d-measure.mjs` |
| Synthetic generator + unit test | `src/test/activity-synthetic.ts`, `src/test/activity-synthetic.test.ts` |
| Measurement fixture knobs | `src/adapters/substrate/fixture.ts` (`fixtureActivityEvents`, `fixtureActivityBump`), `src/adapters/github/fixture.ts` (`fixtureActivityOnly`) |
| Fixture note | The production fixture adapter imports the synthetic generator from `src/test/activity-synthetic.ts` (knobs read from the page URL). This is intentional for the measurement harness; it is inert outside fixture mode but the generator is bundled with the fixture adapter in production builds (reviewed at P1-D PR review, accepted). |

Capture harness command (run 2026-12-28, 6 tests passed, 53.1s):

```bash
cd packages/xtrm-app
XTRM_SCREENSHOTS_DIR=docs npx playwright test e2e/activity-p1d-acceptance.spec.ts --workers=1
```

Every image is checked by `e2e/scale-capture.ts` `capture()`: >4096 bytes, >16 colours, dominant colour <98% of pixels.

## §9.3 Capture matrix

### `/activity` after P1-D

All captures use fixture adapters, `/activity?time=all`, viewport height 900, Chromium headless, default shell/rail layout.

| Viewport | Theme | Inspector closed | Inspector open |
| --- | --- | --- | --- |
| 1440 | light | `docs/activity-p1d-captures/global-1440-light-closed.png` | `docs/activity-p1d-captures/global-1440-light-inspector.png` |
| 1440 | dark | `docs/activity-p1d-captures/global-1440-dark-closed.png` | `docs/activity-p1d-captures/global-1440-dark-inspector.png` |
| 1000 | light | `docs/activity-p1d-captures/global-1000-light-closed.png` | `docs/activity-p1d-captures/global-1000-light-inspector.png` |
| 1000 | dark | `docs/activity-p1d-captures/global-1000-dark-closed.png` | `docs/activity-p1d-captures/global-1000-dark-inspector.png` |
| 700 (narrow) | light | `docs/activity-p1d-captures/global-700-light-closed.png` | — |
| 700 (narrow) | dark | `docs/activity-p1d-captures/global-700-dark-closed.png` | — |
| 480 (narrow) | light | `docs/activity-p1d-captures/global-480-light-closed.png` | — |
| 480 (narrow) | dark | `docs/activity-p1d-captures/global-480-dark-closed.png` | — |

The 700px and 480px captures cover the constrained two-line form below the 820px container breakpoint; 700px is a mid-narrow width and 480px is the compact width already used by P1-C.

Two disclosed limitations of this capture set:

- **Inspector-open captures show the loading skeleton.** All four open-state captures were taken while the Inspector body was still loading (skeleton bars visible, e.g. `global-1440-dark-inspector.png`). They evidence the open-pane layout and resize behaviour; loaded cross-repository Inspector content is evidenced by the unit test `resolves the Inspector to the row's own repository across scopes` (§9.4/§9.5), not by these images.
- **Below ~340px feed-container width, key/repository text clips.** In the 480px captures (480px viewport with the sidebar expanded, leaving a ~176px feed container) the reference key and repository are cut mid-glyph and the Substrate tab is clipped. At 700px (~445px container) every fact renders fully. This presentation was accepted under the P1-C coordinator waiver (XTRM-394.17 decision seq 8) and the operator approval below; the stacked mini-row fix is tracked as follow-up **XTRM-394.20**.

### Repository Activity before/after

| Time point | Artifact |
| --- | --- |
| Before (P1-C baseline, light) | `docs/activity-p1c-captures/repo-1440-light.png` |
| Before reference (P1-B) | `docs/activity-p1b-captures/global-activity-1600-light.png`, `docs/activity-p1b-captures/global-activity-1600-dark.png` |
| After (P1-D, light) | `docs/activity-p1d-captures/repo-1440-light-after.png` |
| After (P1-D, dark) | `docs/activity-p1d-captures/repo-1440-dark-after.png` |

Repository route retains shipped P0 grammar (no day separators); `/activity` shows day separators, fixed time/kind/repository/reference/actor anchors in wide mode and the 48px two-line form below 820px. P1-D did not change the repository Activity layout; the after captures re-verify it beside the new global captures.

## §9.4/§9.5 Verified semantics and selection cases

All named tests are in `packages/xtrm-app`; targeted run 2026-12-28: 8 test files, 81 tests passed (`vitest run ...`), plus the 6-test Playwright acceptance spec passed.

| Requirement | Named test / evidence |
| --- | --- |
| Two owners | `src/surfaces/ActivitySurface.test.tsx` — `renders multi-repository rows on the global route and exposes the wide scope controls` (alpha/app + beta/app dataset) |
| Duplicate repository names | `src/surfaces/ActivitySurface.test.tsx` — `never attributes Substrate rows for duplicate-named repositories`; `keeps Substrate rows unattributed for a duplicate name even under an owner filter` |
| Multi-select intersection and Clear semantics | `src/surfaces/ActivitySurface.test.tsx` — `intersects owner and repository multi-selects and treats Clear as unrestricted`; `searches repositories by owner, groups them by owner, and commits time and repository controls once`; `closes a popover with Escape and commits the draft atomically`; `drops explicit repository selections excluded by a new organization filter and reports the count` |
| No matches | `src/surfaces/ActivitySurface.test.tsx` — `shows the no-matches empty state with Reset filters when filters match nothing` |
| Unavailable/removed repository | `src/surfaces/ActivitySurface.test.tsx` — `rejects a stale repository ID without broadening to all repositories`; `shows an em dash, not a zero, for a source whose read failed`; `keeps successful rows beside one compact expandable partial-failure warning`; `src/activity/feed.test.ts` — `reports a failing source as its own error instead of empty rows` |
| URL restore and Back/Forward | `src/surfaces/ActivitySurface.test.tsx` — `restores saved global filters for a later visit`; `returns Reset filters to defaults, not the shell repository, and keeps Back/Forward in sync` (includes `history.back()` and `history.forward()`) |
| No implicit shell-scope substitution | `src/surfaces/ActivitySurface.test.tsx` — `does not substitute the shell repository into global rows or filters`; `returns Reset filters to defaults, not the shell repository, and keeps Back/Forward in sync`; `keeps the repository route fixed-scoped with the repository name and a Global activity link`; `keeps a repository route scoped to its own repository even when other tracked repos are recent` |
| Opened + merged rows for one PR | `src/activity/github.test.ts` — `splits a merged PR into opened and merged rows with distinct verified times`; `splits a closed PR using its verified close time, never updatedAt` |
| Same-timestamp ordering | `src/activity/merge.test.ts` — `orders newest first and breaks a same-timestamp tie by id, deterministically` |
| Partial source failure | `src/activity/feed.test.ts` — `reports a failing source as its own error instead of empty rows`; `src/activity/merge.test.ts` — `counts per source under filters other than source, and a failed source is unavailable not zero`; `one failing repository scope never blanks the scopes that answered`; `src/app/queries.activity.test.tsx` — `runs once per explicit scope x source and keeps one failing repo/source local`; `src/surfaces/ActivitySurface.test.tsx` — `keeps successful rows beside one compact expandable partial-failure warning` |
| Unknown-time omission | `src/activity/github.test.ts` — `never invents a time: an unreadable date yields no open row`; `omits a merged or closed row when no verified terminal time exists`; `src/activity/feed.test.ts` — `returns one row per github object and skips a row with no readable date`; `does not emit a merged row through the loader when the verified time is absent`; `src/activity/push.test.ts` — `never invents a time or a subject`; `src/activity/substrate.test.ts` — `renders an unreadable row as an explicit marker and keeps the clean rows (ADR-009)` |
| Cursor pages | `src/activity/feed.test.ts` — `passes the substrate cursor through and returns the next cursor for older pages`; `src/app/queries.activity.test.tsx` — `appends an older page only to the scope and source that asked for it` |
| Duplicate observations | `src/activity/merge.test.ts` — `dedupes a duplicate observation by id across pages and scopes`; `counts a row observed twice only once` |
| Refresh anchoring | `src/surfaces/ActivitySurface.test.tsx` — `inserts new rows at the top when already there, keeping an expanded selection`; `buffers new rows while scrolled and shows a single new-events bar that returns to the top`; `refreshes the feed from the header without leaving the control stuck`; `e2e/activity-global-geometry.spec.ts` — `the visible anchor row survives the wide-to-narrow breakpoint crossing`, `expanding a row pushes the following rows down (measured variable height)` |
| Cross-repository Inspector resolution | `src/surfaces/ActivitySurface.test.tsx` — `resolves the Inspector to the row's own repository across scopes` (asserts `getPull` called for beta/app#2, not alpha/app#2, and drawer shows Beta change); `opens the inspector instead of a panel of its own` |

Additional geometry/responsive evidence: `src/surfaces/ActivitySurface.test.tsx` — `anchors time, kind, repository, reference and actor in fixed wide slots`; `uses the 48px two-line constrained form below 820px`; `wraps toolbar controls below 520px instead of truncating them`; `renders Today/Yesterday day separators inside the virtualized scroll region`; `caps loaded global repository scopes and shows a visible truncation notice`.

## §9.6 Measurements, method and budgets

### Method and conditions

- Machine: Linux 6.12.118+deb13-amd64, x64, 12 logical CPUs (AMD EPYC 9645 96-Core Processor), 31.3 GiB RAM, Node v24.15.0.
- Browser: headless Chromium 153.0.8010.12 via Playwright, viewport 1440×900, device scale factor 1.
- App serving mode: Vite dev server, fixture adapters unless noted; this is the same mode as the Playwright suite. These are dev-mode numbers and therefore conservative versus a production `vite build` bundle.
- Synthetic dataset: deterministic `syntheticJournalEntries(N)` mapped through the production `journalFeedRows` mapper; fixture GitHub activity rows are emptied with `fixtureActivityOnly=1` so the dataset is exactly N normalized events (5 tracked repository names remain for the global scope fan-out; Substrate rows are project-wide and mapped to `xtrm-dev/xtrm`). N = 100 / 1,000 / 10,000, fresh browser context per route/size.
- P0 baseline: repository route `/rep/xtrm-dev/xtrm/code/activity?time=all` with Substrate source selected (same N synthetic events).
- Global workload: `/activity?time=all&type=journal` with the same N events.
- Filter latency: time-preset menu item click → committed DOM mutation plus next animation frame; n=20 alternating Last 7d/All available (synthetic) or Last 30d/All available (live).
- Update latency (synthetic): Refresh click → new row/tab-count DOM mutation plus next animation frame; n=20 local-fixture samples. It excludes network time and measures local source reload + merge + render. (Live refresh below includes network time.)
- Scroll: 30 programmatic scroll steps across the feed scroll height, rAF frame deltas reported with nearest-rank p50/p95/max; DOM/heap re-read after scroll.
- Heap: Chromium CDP `HeapProfiler.collectGarbage` then `Performance.getMetrics` `JSHeapUsedSize` (retained heap, MB).
- DOM: `document.querySelectorAll('*').length` total elements; feed DOM is the `<ol aria-label="Activity feed">` subtree including itself; rendered rows are direct `li[data-activity-row-id]` in the virtual window.
- Live dataset: live GitHub API via Console v2 backend for three tracked public repositories `xtrm-dev/xtrm`, `xtrm-dev/core`, `xtrm-dev/specialists`; Substrate is the fixture adapter (10 canned journal rows for `xtrm-dev/xtrm`). The proxy between the backend and `https://api.github.com` counted upstream requests; browser requests to `/api/github/` were counted separately.
- Rate-limit headroom is computed from counted proxy requests, with the live `gh api rate_limit` core reading recorded as an observed cross-check.

### Synthetic measurements (2026-12-28T21:34:58Z, `docs/activity-p1d-synthetic-measurements.json`)

P0 baseline (repository route, Substrate source):

| N | Initial load ms | Update p50 / p95 ms | DOM total / feed | Rendered rows | Heap before MB | Scroll frame p50 / p95 / max ms | Heap after MB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 3291.4 | 94.8 / 259.7 | 1110 / 851 | 32 | 36.71 | 50.0 / 150.1 / 166.6 | 38.22 |
| 1,000 | 2270.0 | 151.4 / 278.3 | 1110 / 851 | 32 | 37.40 | 116.7 / 266.7 / 283.3 | 37.54 |
| 10,000 | 2136.8 | 537.9 / 702.2 | 1110 / 851 | 32 | 44.41 | 150.1 / 283.3 / 300.0 | 51.12 |

Global `/activity` (same N synthetic normalized events):

| N | Initial load ms | Filter p50 / p95 ms | Update p50 / p95 ms | DOM total / feed | Rendered rows | Heap before MB | Scroll frame p50 / p95 / max ms | Rendered rows at bottom | Heap after MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 1653.6 | 161.5 / 284.2 | 101.2 / 269.2 | 845 / 573 | 20 | 36.29 | 33.4 / 100.1 / 116.8 | 20 | 38.64 |
| 1,000 | 1500.2 | 153.1 / 333.0 | 124.1 / 250.1 | 1061 / 789 | 30 | 38.07 | 83.3 / 166.6 / 183.3 | 30 | 40.27 |
| 10,000 | 2273.3 | 226.5 / 316.8 | 443.5 / 519.3 | 1083 / 811 | 31 | 44.02 | 83.4 / 183.3 / 183.3 | 31 | 55.33 |

DOM and rendered-row counts stay bounded at 10,000 events (global 1,083 elements / 31 rows vs baseline 1,110 / 32). Scroll preserves virtualization at the bottom (31 rendered rows at 10,000 events; last rendered row advances to the tail of the dataset as recorded in the raw JSON).

### Real multi-repo measurements (2026-12-28T21:32:35Z, `docs/activity-p1d-live-measurements.json`)

Dataset loaded on the global route: 476 rows (`All 476`, `GitHub 466`, `Substrate 10`). The 466 GitHub rows are live data from the three tracked public repositories; 10 Substrate rows are fixture test rows.

| Measurement | Result |
| --- | --- |
| P0 baseline single repo initial | 102 upstream / 57 browser API requests; load 13,977.3 ms; DOM 1067 total / 808 feed / 32 rows; heap 39.76 MB |
| P0 baseline single repo refresh (n=1) | 73 upstream / 27 browser API requests; 10,807.5 ms |
| Real multi-repo initial | 216 upstream / 84 browser API requests; load 12,895.6 ms; DOM 1174 / 903 / 29 rows; heap 40.62 MB |
| Real multi-repo filter (n=20) | p50 177.3 ms, p95 413.2 ms, max 467.0 ms; 0 upstream requests during filtering |
| Real multi-repo refresh (n=5, all in one bounded session) | p50 10,741.5 ms, p95 11,537.4 ms, min 9,870.2, max 11,537.4 ms; upstream per refresh 117, 117, 135, 117, 159 (mean 129); browser API per refresh 81 (mean 81) |
| Real multi-repo scroll | frame p50 83.3 ms, p95 216.7 ms, max 216.7 ms; rendered rows 29 → 23 at bottom; max scrollTop 15,383; DOM 1174 → 971; heap 40.62 → 41.54 MB |
| Live rate limit (below/after) | core limit 5000; before remaining 4,944 (used 56); after remaining 4,513 (used 487; delta 431). The proxy counted 1,036 upstream requests across the whole session; headroom below uses that conservative counted number. |

Rate-limit headroom from counted requests:

- Measured warm 3-repo refresh: 117 upstream requests = 2.34% of 5,000/hour; 42 such refreshes from a full hourly budget before exhaustion.
- Highest measured refresh (cache-TTL expiry of PR detail reads): 159 upstream = 3.18%; 31 refreshes from a full budget.
- Worst-case measured per-repo figure is 39–53 upstream/refresh; the 12-scope global cap extrapolates to 468–636 upstream per refresh (9.36–12.72% of 5,000), i.e. 7.9–10.7 refreshes/hour from a fresh budget. This is an extrapolation from counted per-repo requests, not a claim of a 12-repo live run.
- Full measurement session counted 1,036 upstream requests = 20.72% of 5,000, leaving 79.28% computed headroom; observed `gh api rate_limit` remaining was 4,513/5,000 = 90.26%.

### Proposed numeric budgets and pass/fail (operator-approved with this report)

Budgets are **proposed** thresholds derived from the P0 baseline measured in the same runs, stated here with their measured results; the operator approved the evidence pack including these thresholds at the gate (see Operator approval). P0 source: the repository Activity route at base commit `002a41ee` — its grammar is unchanged since the shipped repository Activity (P1-B/P1-C kept it), measured in these same runs (baseline columns shown); a threshold is stated for every row. Synthetic update/scroll budgets allow ~1.2–1.6× that baseline (rounded); filter/live budgets are stated below.

| Metric / scenario | P0 baseline measured | Budget (pass threshold) | Measured global/live | Result |
| --- | --- | --- | --- | --- |
| Synthetic filter p50, all N | baseline has no global filter (baseline update p50 94.8–537.9 ms) | ≤ 300 ms | 161.5 / 153.1 / 226.5 ms | PASS |
| Synthetic filter p95, all N | — | ≤ 450 ms | 284.2 / 333.0 / 316.8 ms | PASS |
| Live multi-repo filter p50 / p95 | — | ≤ 300 / ≤ 450 ms | 177.3 / 413.2 ms | PASS |
| Synthetic update p50 at 100 / 1,000 / 10,000 | 94.8 / 151.4 / 537.9 ms | ≤ 200 / ≤ 200 / ≤ 700 ms | 101.2 / 124.1 / 443.5 ms | PASS |
| Synthetic update p95 at 100 / 1,000 / 10,000 | 259.7 / 278.3 / 702.2 ms | ≤ 400 / ≤ 400 / ≤ 950 ms | 269.2 / 250.1 / 519.3 ms | PASS |
| Live multi-repo refresh p50 / p95 | single-repo refresh 10,807.5 ms (n=1) | ≤ 15,000 ms p50 and p95 | 10,741.5 / 11,537.4 ms | PASS |
| Synthetic initial load, all N | 3291.4 / 2270.0 / 2136.8 ms | ≤ 4,000 ms | 1653.6 / 1500.2 / 2273.3 ms (baseline max 3291.4) | PASS |
| Synthetic scroll frame p95 at 100 / 1,000 / 10,000 | 150.1 / 266.7 / 283.3 ms | ≤ 190 / ≤ 335 / ≤ 360 ms (≈1.27× P0) | 100.1 / 166.6 / 183.3 ms | PASS |
| Live multi-repo scroll frame p95 | synthetic 10k P0 283.3 ms | ≤ 360 ms | 216.7 ms | PASS |
| Virtual rendered rows | 32 | ≤ 40 | synthetic max 31; live 29 before/23 after scroll | PASS |
| Total DOM elements | 1110 | ≤ 1300 | synthetic max 1083; live max 1174 | PASS |
| Feed DOM elements | 851 | ≤ 950 | synthetic max 811; live max 903 | PASS |
| Retained heap before scroll | max 44.41 MB | ≤ 70 MB | synthetic max 44.02 MB; live 40.62 MB | PASS |
| Retained heap after scroll | max 51.12 MB | ≤ 85 MB | synthetic max 55.33 MB; live 41.54 MB | PASS |
| Browser→backend API requests per refresh | 27 per repo | ≤ 30 per repo; ≤ 90 for 3 repos | 27 per repo; 81 for 3 repos | PASS |
| Upstream GitHub requests per refresh | 73 single repo (one sample) | ≤ 80 per repo; ≤ 240 for 3-repo refresh | baseline 73; multi 117–159 (mean 129) | PASS |
| Upstream GitHub requests initial load | 102 single repo | ≤ 120 per repo; ≤ 360 for 3 repos | baseline 102; multi 216 | PASS |
| Headroom after one 3-repo refresh (counted) | limit 5000 | ≥ 95% remaining (≤ 240 requests consumed) | mean 129 → 97.42% remaining (max 159 → 96.82%) | PASS |
| Headroom after full measurement session (counted) | limit 5000 | ≥ 75% remaining computed from counted requests | 1,036 counted → 79.28% remaining; observed `rate_limit` 90.26% remaining | PASS |
| 12-scope extrapolated refresh at the global cap | — (extrapolation from per-repo counts, no 12-repo live run) | ≤ 15% of 5,000/hr per refresh (proposed) | 468–636 upstream = 9.36–12.72% | PASS (extrapolated) |

No budget misses. The fallback of disabling the global entry was not invoked; local repository Activity remained within its P0-shaped budget and its tests/captures pass.

## §9.7 Keyboard, focus, accessible names, non-colour cues

Both themes (`light` and `dark`) are exercised by `e2e/activity-p1d-acceptance.spec.ts` — `keyboard, focus and accessible names (light)` and `(dark)`, both passed 2026-12-28:

- Theme applied and asserted via `document.documentElement.dataset.theme`.
- Visible heading `Global activity`; tablist accessible name `Activity source`; named buttons `Organizations filter`, `Repositories filter`, `Event types filter`, `Time filter: All available`.
- Row time exposes `aria-label` matching `HH:MM:SS local time, … UTC`; repository exposes `Repository owner/name`; target exposes `Issue|Pull request|GitHub issue <ref>`; day separator has a non-empty `aria-label`; actor exposes `Actor <name>` when present.
- Non-colour cues: every visible row states its kind as text (`activity-kind`), row actions (`Open on GitHub` / `Copy reference`) have accessible names even while the hover/focus affordance is visually hidden, and selection controls expose checkbox/tab roles and `aria-selected`/`aria-checked` state.
- Filter popover: Enter opens `Organizations options`; Escape closes it and returns focus to the trigger.
- Tabs: ArrowRight/ArrowLeft move selection and update `aria-selected`.
- Space on the expansion chevron opens the body without opening the Inspector; Enter on a row opens the Inspector; Escape closes the Inspector and returns focus to the originating row.
- Unit keyboard/focus coverage: `src/surfaces/ActivitySurface.test.tsx` — `keeps Space on the chevron to expansion, inspects on Enter and returns focus on Inspector close`; responsive/toolbar tests listed above.
- Visual capture matrix shows both themes at wide/medium/narrow widths and Inspector open/closed; captures pass the non-blank image assertions in `e2e/scale-capture.ts`.

## Operator approval and recommendation

**Operator approval of captures and G1 evidence: APPROVED 2026-12-28**, recorded as journal decision seq 4 on XTRM-394.18 (operator reviewed this pack, including the sub-340px presentation disclosed above and the proposed budget thresholds). The earlier pending wording in this report was superseded by that decision at PR review.

**Go/no-go recommendation: GO.** All §9.3–§9.7 evidence is present, all targeted tests pass, and every proposed numeric budget passes. No blocking defect or budget miss was exposed and no fallback is needed. P1 is complete once this evidence PR merges.

## Follow-up candidates (not created here)

No blocking defect or budget miss was found. Non-blocking candidates for a later Issue (coordinator/planning owns creation):

1. Repeat the performance matrix against a production `vite build` bundle and with live Substrate instead of the fixture Substrate adapter; current budgets are anchored to dev-server measurements as stated above.
2. If scroll frame p95 needs to be tightened below ~200 ms on all hosts, profile the shared virtualized row scroll path (baseline and global both showed similar headless frame times); current budgets pass relative to the P0 baseline.

## Verification summary

- Playwright acceptance spec: 6 passed (capture matrix + repository captures + keyboard/accessibility in both themes), 53.1s, 2026-12-28.
- Targeted Vitest: 8 files, 81 tests passed (ActivitySurface, feed, synthetic generator, merge, github, substrate, push, queries.activity), 25.57s, 2026-12-28.
- Typecheck: `npx tsc --noEmit` exit 0, 2026-12-28.
- CodeGraph: `codegraph status --strict` exit 0 (index up to date; only the 7.8 MB Obsidian plugin exceeds size limit).
