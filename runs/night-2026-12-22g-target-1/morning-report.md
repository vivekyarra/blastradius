# Shipping v5.7.0 would break 5 of 48 dependents (155,136,109 weekly downloads)

**5** projects break · **48** projects compared · **2 of 2** fixes proven · **2 h 27 min** run time · **0** restarts

| Broken project | On v5.6.0 | On v5.7.0 | With the fix | Fix |
| --- | --- | --- | --- | --- |
| @aws-sdk/xml-builder | passes 2 of 2 | fails 3 of 3 | passes | [PR #10](https://github.com/vivekyarra/fast-xml-parser/pull/10) |
| @salesforce/agents | passes 2 of 2 | fails 3 of 3 | passes | [PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9) |
| @salesforce/packaging | passes 2 of 2 | fails 3 of 3 | passes | [PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9) |
| @salesforce/source-deploy-retrieve | passes 2 of 2 | fails 3 of 3 | passes | [PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9) |
| @salesforce/source-tracking | passes 2 of 2 | fails 3 of 3 | passes | [PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9) |

## Needs you

- [fix PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9) — Break 1 (4 projects); proven on real projects, ready for your review
- [fix PR #10](https://github.com/vivekyarra/fast-xml-parser/pull/10) — Break 2 (@aws-sdk/xml-builder); proven on real projects, ready for your review
- See “What went wrong tonight” for exclusions and failures.

## Breaks found

- Break 1 (4 projects): the library broke existing callers. Culprit [869ec8b3](https://github.com/NaturalIntelligence/fast-xml-parser/commit/869ec8b3588304a3a6aa9f22e38445e06d4547c8) — Use @nodable/entities v2.1.0.
- The candidate fails because fast-xml-parser ships an invalid TypeScript declaration containing \`devlare class XMLBuilder\`, while the baseline compiles successfully. The error is in the library's published \`lib/fxp.d.cts\` and is independent of dependent application code or runtime environment.
- [@salesforce/agents](https://github.com/forcedotcom/agents) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/packaging](https://github.com/forcedotcom/packaging) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/source-deploy-retrieve](https://github.com/forcedotcom/source-deploy-retrieve) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- [@salesforce/source-tracking](https://github.com/forcedotcom/source-tracking) — node\_modules/fast-xml-parser/lib/fxp.d.cts:732:1 - error TS1435: Unknown keyword or identifier. Did you mean 'declare'?
- Break 2 (@aws-sdk/xml-builder): the library broke existing callers. Culprit [869ec8b3](https://github.com/NaturalIntelligence/fast-xml-parser/commit/869ec8b3588304a3a6aa9f22e38445e06d4547c8) — Use @nodable/entities v2.1.0.
- The candidate fast-xml-parser update routes configured entities through @nodable/entities validation and rejects numeric character-reference keys such as #xD, causing previously passing dependent tests to fail. The failure is deterministic in the library parsing path rather than environment-specific, and follows the entity-decoder dependency change.
- [@aws-sdk/xml-builder](https://github.com/aws/aws-sdk-js-v3) — × should parse a valid xml string without xml header 9ms

## Fixes

- Break 1 (4 projects): 1 fix attempt
- Attempt 1: Tirion session sess\_fa2a33b6b4e690e0 (completed; success). SonarQube quality gate: [passed](https://sonarcloud.io/summary/new_code?id=vivekyarra_fast-xml-parser&pullRequest=9). 0 new issues reported; issues fixed not verifiable from saved analyses.
- Re-proof: fix-proven; 4 broken → 4 now passing, 34 compatible → 34 still passing.
- [fix PR #9](https://github.com/vivekyarra/fast-xml-parser/pull/9)
- Break 2 (@aws-sdk/xml-builder): 1 fix attempt
- Attempt 1: Tirion session sess\_b2eed834b0e3a68e (completed; success). SonarQube quality gate: [passed](https://sonarcloud.io/summary/new_code?id=vivekyarra_fast-xml-parser&pullRequest=10). 0 new issues reported; issues fixed not verifiable from saved analyses.
- Re-proof: fix-proven; 1 broken → 1 now passing, 34 compatible → 34 still passing.
- [fix PR #10](https://github.com/vivekyarra/fast-xml-parser/pull/10)

## What went wrong tonight

- Restarts: 0 recorded.
- 2026-12-22T17:55:31.420Z dependent.skipped: deepthink-js — did not exist yet when the candidate was released
- 2026-12-22T17:55:32.525Z dependent.skipped: generator-jhipster — its build needs 8 GB of memory, more than this computer can spare
- 2026-12-22T17:55:33.445Z dependent.skipped: @rowsncolumns/toolkit — its repository is private
- 2026-12-22T17:55:34.073Z dependent.skipped: @tangle-network/agent-app — did not exist yet when the candidate was released
- @abaplint/core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @cyanheads/mcp-ts-core: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @dangahagan/weather-mcp: not-a-dependent — it never installs the target package; excluded from the break comparison.
- @jellybrick/dbus-next: not-a-dependent — it never installs the target package; excluded from the break comparison.
- amazon-sp-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- ebay-api: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- geostyler-qgis-parser: not-a-dependent — it never installs the target package; excluded from the break comparison.
- ringcentral-web-phone: baseline-broken — its tests already fail on the baseline release; excluded from the break comparison.
- sfdx-hardis: flaky — its result changed between identical runs; excluded from the break comparison.

## Night stats

- Start: 2026-12-22T17:55:29.741Z; end: 2026-12-22T20:22:41.838Z; wall-clock: 8,832s.
- Dependents tested on both refs (recorded results): 52.
- Verdicts (57 dependents): 5 newly-broken, 34 compatible, 9 no new failures, 3 baseline-broken, 1 flaky, 5 not-a-dependent.
- No new failures: some tests of these projects already failed on the baseline, and the candidate added none. @testomatio/reporter (397 pass, 7 known failures); react-xml-viewer (8 pass, 1 known failure); @rowanmanning/feed-parser (1,411 pass, 2 known failures); sitemapper (69 pass, 2 known failures); igir (382 pass, 2 known failures); @vivliostyle/cli (160 pass, 10 known failures); @camunda8/sdk (137 pass, 1 known failure); just-bash (217 pass, 1 known failure); snowflake-sdk (1,016 pass, 15 known failures).
- Test runs recorded: 136 matrix, 86 downstream retest executions logged. Bisect probes: 8; re-proof checks: 73; fix test steps: 2.
- Tirion runs with saved receipts: 2; tokens: 1,297,019 recorded.
- Model calls: 4 crew requests logged; Tirion: 0 recorded (2 receipts missing usage).
