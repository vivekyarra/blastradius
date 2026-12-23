# No dependent breaks confirmed for v5.10.0: 52 conclusive comparisons

**0** projects break · **52** projects compared · **1 h 22 min** run time · **0** restarts

## Needs you

- See “What went wrong tonight” for exclusions and failures.

## Breaks found

- None recorded.

## Fixes

- None recorded.

## What went wrong tonight

- Restarts: 0 recorded.
- 2026-12-22T22:39:58.325Z dependent.skipped: generator-jhipster — its build needs 8 GB of memory, more than this computer can spare
- 2026-12-22T22:40:10.800Z dependent.skipped: @rowsncolumns/toolkit — its repository is private
- @abaplint/core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @dangahagan/weather-mcp: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @juspay/neurolink: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- @tangle-network/agent-app: install-failed — its own install fails before the library is swapped in; excluded from the break comparison.
- amazon-sp-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- geostyler-qgis-parser: not-a-dependent — it never installs the target package; excluded from the break comparison.
- ringcentral-web-phone: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.

## Night stats

- Start: 2026-12-22T22:39:25.438Z; end: 2026-12-23T00:01:48.438Z; wall-clock: 4,943s.
- Dependents tested on both refs (recorded results): 55.
- Verdicts (59 dependents): 44 compatible, 8 no new failures, 3 baseline-broken, 1 install-failed, 3 not-a-dependent.
- No new failures: some tests of these projects already failed on the baseline, and the candidate added none. @testomatio/reporter (476 pass, 10 known failures); react-xml-viewer (8 pass, 1 known failure); @rowanmanning/feed-parser (1,411 pass, 2 known failures); sitemapper (69 pass, 2 known failures); @vivliostyle/cli (227 pass, 10 known failures); @techspokes/typescript-wsdl-client (536 pass, 1 known failure); @camunda8/sdk (141 pass, 1 known failure); snowflake-sdk (1,069 pass, 10 known failures).
- Test runs recorded: 121 matrix, 0 downstream retest executions logged. Bisect probes: 0; re-proof checks: 0; fix test steps: 0.
- Tirion runs with saved receipts: 0; tokens: 0 recorded.
- Model calls: 0 crew requests logged; Tirion: 0 recorded.
