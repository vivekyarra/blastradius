# BlastRadius

Before cutting a release, a library maintainer can run their own tests but still not know which downstream projects will break. BlastRadius runs the same pinned dependent checkouts against a baseline and a candidate. [Rust Crater](https://github.com/rust-lang/crater), [Node.js CITGM](https://github.com/nodejs/citgm), and DownstreamCI established this kind of downstream testing. BlastRadius adds a repair loop: classify the break, bisect it, ask Tirion to fix it, check the fix with SonarQube Cloud, and re-run downstream tests before asking a human to review the patch.

## The crew

| Role | What it does and hands off |
| --- | --- |
| Scout | `scout` finds npm dependents with GitHub repos, real test scripts, and ranges that include the baseline major. At run time Scout enqueues the configured dependents and records skips and available weekly download counts. |
| Runner | Packs the pinned library commits and runs both variants (plus flake checks where needed) in Docker. Saves results, pinned dependent commits, and test logs. |
| Judge | Groups new failures and records a blame category and short explanation from the saved test evidence. |
| Bisector | Probes first-parent history for library regressions using a failing dependent. Records the culprit or why it could not establish one. |
| Fixer (Tirion) | Tries up to three compatibility repairs with a regression test. BlastRadius can publish a tested patch to the configured fork as a PR; it does not merge it. |
| Gatekeeper (SonarQube Cloud) | Checks for fresh PR analysis on the pushed SHA and sends new issues back to the Fixer. Verify then retests both the affected dependents and previously compatible ones. A fix is only proven with green library/downstream tests and a passing gate. |
| Herald | Turns saved evidence into a short terminal report and Markdown and HTML morning reports, including PRs awaiting human review and things the run could not verify. |

## Backtest: fast-xml-parser 5.7.0

The checked-in comparison is `v5.6.0` → `v5.7.0` against a pinned `@aws-sdk/xml-builder` checkout. This was a **minor** release, but it broke the SDK's `addEntity("#xD")` usage. See fast-xml-parser issues [#822](https://github.com/NaturalIntelligence/fast-xml-parser/issues/822), [#823](https://github.com/NaturalIntelligence/fast-xml-parser/issues/823), and [#824](https://github.com/NaturalIntelligence/fast-xml-parser/issues/824). The backtest asks what the maintainer could have learned before shipping. The reports describe what the run actually observed; the fixture configuration is not evidence of a completed run or approved fix.

## Setup

- Node.js **22.18+**, Git, and a running Docker daemon. The runner needs network access for checkouts and package installs. For a custom Docker installation, set `BLASTRADIUS_DOCKER` to the absolute executable path.
- Run `npm ci`, `npm run build`, and optionally `npm link` to install the `blastradius` command locally. Without linking, use `node dist/src/cli.js` in place of `blastradius`.
- Run `omega login` for model calls. For repair runs, install Tirion, sign it in, and authenticate `gh` with access to the configured **library fork**. Configure `target.forkRepoUrl` and `sonar.libraryProjectKey` for a fork with PR analysis enabled.
- Copy `.env.example` to `.env` and set `SONAR_TOKEN`. Load it with `node --env-file=.env dist/src/cli.js night ...`, or export it in the shell before using the linked command. Do not put tokens in `blastradius.config.json`. Without a usable SonarQube credential/analysis, a fix cannot be marked proven.

## Commands

```sh
blastradius validate-config [path]
blastradius scout --limit 10
blastradius night --run-id backtest --hours 6
blastradius night --run-id backtest --config blastradius.config.json --hours 6
blastradius status backtest
blastradius log backtest --follow
blastradius report backtest
```

`night` generates an ID if none is supplied. `--hours` sets the time budget for **this invocation**, including all comparisons; omit it for no invocation deadline. Reuse the same run ID and state directory to resume. `status` prints the phase, durable queue counts, and the last ten events. `log`, `status`, and `report` also accept `--config path` to locate a non-default run directory. Reports are written to `runs/<runId>/morning-report.md` and `runs/<runId>/morning-report.html` by default. Open the HTML locally; it needs no other assets. See [`runs/`](runs/) for run logs and evidence.

For several comparisons, replace `target` with a `targets` array of full target objects (`npmName`, `repoUrl`, `baselineRef`, `candidateRef`, and optional `forkRepoUrl`). For example, put the backtest first and then the latest published **tag** versus the default branch (`HEAD` or an explicit branch). The tag is configured, not auto-discovered. The targets share the configured dependent list and runner settings. `night` saves the comparison plan and uses `<runId>-target-1`, `<runId>-target-2`, etc. Use the night ID to inspect all comparisons, or a sub-run ID for just one. A failed comparison stays resumable; later comparisons can still run. A completed one is skipped.

## Crash safety and the pull-the-plug test

Omega checkpoints the current phase. Phase outputs are written atomically before the workflow advances. The durable matrix queue uses stable job keys, reclaims interrupted leases, and rebuilds missing result files from acknowledged jobs. Judge findings, bisection probes, repair attempts, and verification checks have their own checkpoints. `night` appends a five-minute heartbeat with queue counts while a comparison is active. When Node receives SIGINT or SIGTERM, it writes `run.interrupted` before exiting; a hard kill can leave no interruption event.

Try `night --run-id pull-the-plug`, watch `log pull-the-plug --follow`, stop the night during the matrix after at least one result is saved, and invoke `night` again with the same ID. Look for `run.resumed`, the retained queue counts, and no rerun of acknowledged jobs. `test/pipeline.test.ts` performs a hard-kill version of this check without Docker. Keep both `paths.stateDir` and `paths.runsDir`. Use only one writer per run; stop the original process before resuming. Work that had not durably finished can replay. `blastradius cleanup <runId>` prunes unused Docker volumes; wait until you no longer need the retained installs for retests.

## Safety and limitations

- Third-party dependency installation, builds, and test commands run in Docker. Git operations and Tirion run on the host; review the workspace, configured commands, and credential scope before starting. Docker is not a security boundary for arbitrary hostile workloads.
- BlastRadius never merges a fix. Review the PR, gate, and re-proof evidence yourself. The approval list is the run's recorded state, not a live query of GitHub.
- Tokens are supplied by the environment or tool sign-in, not committed to run artifacts. Check logs before sharing them: third-party commands can print arbitrary data.
- Results cover the configured test suites and refs, not every user or usage pattern. Already-broken, flaky, and infrastructure-failed dependents are excluded from the conclusive comparison. Weekly download counts are package downloads, not distinct users; missing counts are not estimated. Incomplete work can leave gaps in the recorded counters.
- Bisection assumes a pass-to-fail transition on first-parent history. The Judge can be wrong, a gate can be unavailable, and a repair can fail to re-prove. An incomplete comparison is not evidence that a release is safe.
- GitHub Actions runs `npm run check` on Node 22.18 and 24. The Node 24 job sends `coverage/lcov.info` to SonarQube Cloud when the repository has `SONAR_TOKEN`. Turn off SonarQube Cloud automatic analysis for this project when enabling CI analysis; automatic analysis cannot import LCOV. The default test suite does not need Docker. Set `BLASTRADIUS_DOCKER_TESTS=1` to opt into the Docker integration test.

[MIT](LICENSE)
