# Shipping v5.7.0 would break 5 of 47 dependents (157,110,536 weekly downloads)

## Needs you

- [fix PR #7](https://github.com/vivekyarra/fast-xml-parser/pull/7) — Break 1 (4 projects); proven on real projects, awaiting human approval per approvals.json
- [fix PR #8](https://github.com/vivekyarra/fast-xml-parser/pull/8) — Break 2 (@aws-sdk/xml-builder); proven on real projects, awaiting human approval per approvals.json
- See “What went wrong tonight” for exclusions and failures.

## Breaks found

- Break 1 (4 projects): the library broke existing callers. Culprit [869ec8b3](https://github.com/NaturalIntelligence/fast-xml-parser/commit/869ec8b3588304a3a6aa9f22e38445e06d4547c8) — Use @nodable/entities v2.1.0.
- The failure is caused by an invalid TypeScript declaration shipped by fast-xml-parser: \`devlare class XMLBuilder\` in \`lib/fxp.d.cts\`. This is a library packaging/type-definition regression, independent of dependent application code or environment.
- [@salesforce/agents](https://github.com/forcedotcom/agents) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/packaging](https://github.com/forcedotcom/packaging) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/source-deploy-retrieve](https://github.com/forcedotcom/source-deploy-retrieve) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/source-tracking](https://github.com/forcedotcom/source-tracking) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- Break 2 (@aws-sdk/xml-builder): the library broke existing callers. Culprit [869ec8b3](https://github.com/NaturalIntelligence/fast-xml-parser/commit/869ec8b3588304a3a6aa9f22e38445e06d4547c8) — Use @nodable/entities v2.1.0.
- The candidate fast-xml-parser integration with @nodable/entities rejects the valid numeric character reference form #xD while configuring entity handling. The failure originates wholly inside fast-xml-parser and its newly adopted dependency, and breaks the dependent's existing public XML parsing use case.
- [@aws-sdk/xml-builder](https://github.com/aws/aws-sdk-js-v3) — × should parse a valid xml string without xml header 14ms

## Fixes

- Break 1 (4 projects): 1 fix attempt
- Attempt 1: Tirion session sess\_b9fe93825242e877 (completed; success). SonarQube quality gate: [passed](https://sonarcloud.io/summary/new_code?id=vivekyarra_fast-xml-parser&pullRequest=7). 0 new issues reported; issues fixed not verifiable from saved analyses.
- Re-proof: fix-proven; 4 broken → 4 now passing, 33 compatible → 33 still passing.
- [fix PR #7](https://github.com/vivekyarra/fast-xml-parser/pull/7)
- Break 2 (@aws-sdk/xml-builder): 1 fix attempt
- Attempt 1: Tirion session sess\_480a293f093139e6 (completed; success). SonarQube quality gate: [passed](https://sonarcloud.io/summary/new_code?id=vivekyarra_fast-xml-parser&pullRequest=8). 0 new issues reported; issues fixed not verifiable from saved analyses.
- Re-proof: fix-proven; 1 broken → 1 now passing, 33 compatible → 33 still passing.
- [fix PR #8](https://github.com/vivekyarra/fast-xml-parser/pull/8)

## What went wrong tonight

- Restarts: 0 recorded.
- 2026-12-22T10:09:42.578Z dependent.skipped: deepthink-js — did not exist yet when the candidate was released
- 2026-12-22T10:09:45.119Z dependent.skipped: @rowsncolumns/toolkit — its repository is private
- 2026-12-22T10:09:45.889Z dependent.skipped: @tangle-network/agent-app — did not exist yet when the candidate was released
- @abaplint/core: not-a-dependent — it never installs the target package; excluded from the break comparison.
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

## Night stats

- Start: 2026-12-22T10:09:41.090Z; end: 2026-12-22T12:23:17.211Z; wall-clock: 8,016s.
- Dependents tested on both refs (recorded results): 51.
- Verdicts (58 dependents): 5 newly-broken, 33 compatible, 9 no new failures, 4 baseline-broken, 2 install-failed, 5 not-a-dependent.
- No new failures: some tests of these projects already failed on the baseline, and the candidate added none. @testomatio/reporter (397 pass, 7 known failures); react-xml-viewer (8 pass, 1 known failure); @rowanmanning/feed-parser (1,411 pass, 2 known failures); sitemapper (69 pass, 2 known failures); igir (382 pass, 2 known failures); @vivliostyle/cli (160 pass, 10 known failures); @camunda8/sdk (137 pass, 1 known failure); just-bash (217 pass, 1 known failure); snowflake-sdk (1,016 pass, 15 known failures).
- Test runs recorded: 132 matrix, 84 downstream retest executions logged. Bisect probes: 8; re-proof checks: 71; fix test steps: 2.
- Tirion runs with saved receipts: 2; tokens: 1,068,029 recorded.
- Model calls: 4 crew requests logged; Tirion: 0 recorded (2 receipts missing usage).
