# No dependent breaks confirmed for master: 50 conclusive comparisons

**0** projects break · **50** projects compared · **2 h 2 min** run time · **0** restarts

## Needs you

- See “What went wrong tonight” for exclusions and failures.

## Breaks found

- None recorded.

## Fixes

- None recorded.

## What went wrong tonight

- Restarts: 0 recorded.
- 2026-12-22T13:33:45.377Z dependent.skipped: @rowsncolumns/toolkit — its repository is private
- @abaplint/core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @camunda8/sdk: flaky — its result changed between identical runs; excluded from the break comparison.
- @cyanheads/mcp-ts-core: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- @dangahagan/weather-mcp: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- @mobilenext/mobile-mcp: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- @salesforce/metadata-enrichment: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @techspokes/typescript-wsdl-client: timeout — its tests did not finish within the time limit; excluded from the break comparison.
- amazon-sp-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- mailauth: flaky — its result changed between identical runs; excluded from the break comparison.
- ringcentral-web-phone: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.

## Night stats

- Start: 2026-12-22T13:32:55.260Z; end: 2026-12-22T15:34:42.744Z; wall-clock: 7,307s.
- Dependents tested on both refs (recorded results): 57.
- Verdicts (60 dependents): 44 compatible, 6 no new failures, 5 baseline-broken, 2 flaky, 1 timeout, 2 not-a-dependent.
- No new failures: some tests of these projects already failed on the baseline, and the candidate added none. @testomatio/reporter (631 pass, 56 known failures); react-xml-viewer (8 pass, 1 known failure); sitemapper (70 pass, 2 known failures); @tangle-network/agent-app (9,430 pass, 5 known failures); @vivliostyle/cli (655 pass, 11 known failures); snowflake-sdk (1,237 pass, 10 known failures).
- Test runs recorded: 132 matrix, 0 downstream retest executions logged. Bisect probes: 0; re-proof checks: 0; fix test steps: 0.
- Tirion runs with saved receipts: 0; tokens: 0 recorded.
- Model calls: 0 crew requests logged; Tirion: 0 recorded.
