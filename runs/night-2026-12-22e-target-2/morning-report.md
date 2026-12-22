# No dependent breaks confirmed for v5.7.2: 45 conclusive comparisons

**0** projects break · **45** projects compared · **1 h 8 min** run time · **0** restarts

## Needs you

- See “What went wrong tonight” for exclusions and failures.

## Breaks found

- None recorded.

## Fixes

- None recorded.

## What went wrong tonight

- Restarts: 0 recorded.
- 2026-12-22T12:24:31.134Z dependent.skipped: deepthink-js — did not exist yet when the candidate was released
- 2026-12-22T12:25:03.357Z dependent.skipped: @rowsncolumns/toolkit — its repository is private
- 2026-12-22T12:25:11.760Z dependent.skipped: @tangle-network/agent-app — did not exist yet when the candidate was released
- @abaplint/core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @camunda8/sdk: flaky — its result changed between identical runs; excluded from the break comparison.
- @cyanheads/mcp-ts-core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @dangahagan/weather-mcp: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @jellybrick/dbus-next: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @juspay/neurolink: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- amazon-sp-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- ebay-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- generator-jhipster: install-failed — its own install fails before the library is swapped in; excluded from the break comparison.
- geostyler-qgis-parser: not-a-dependent — it never installs the target package; excluded from the break comparison.
- lib-fints: install-failed — its own install fails before the library is swapped in; excluded from the break comparison.
- ringcentral-web-phone: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- specmatic: flaky — its result changed between identical runs; excluded from the break comparison.

## Night stats

- Start: 2026-12-22T12:24:17.578Z; end: 2026-12-22T13:31:55.069Z; wall-clock: 4,057s.
- Dependents tested on both refs (recorded results): 51.
- Verdicts (58 dependents): 37 compatible, 8 no new failures, 4 baseline-broken, 2 flaky, 2 install-failed, 5 not-a-dependent.
- No new failures: some tests of these projects already failed on the baseline, and the candidate added none. @testomatio/reporter (397 pass, 7 known failures); react-xml-viewer (8 pass, 1 known failure); @rowanmanning/feed-parser (1,411 pass, 2 known failures); sitemapper (69 pass, 2 known failures); igir (382 pass, 2 known failures); @vivliostyle/cli (160 pass, 10 known failures); just-bash (217 pass, 1 known failure); snowflake-sdk (1,016 pass, 15 known failures).
- Test runs recorded: 120 matrix, 0 downstream retest executions logged. Bisect probes: 0; re-proof checks: 0; fix test steps: 0.
- Tirion runs with saved receipts: 0; tokens: 0 recorded.
- Model calls: 0 crew requests logged; Tirion: 0 recorded.
