# BlastRadius

**Your tests pass. Whose don't?**

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=vivekyarra_blastradius&metric=alert_status)](https://sonarcloud.io/project/overview?id=vivekyarra_blastradius)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=vivekyarra_blastradius&metric=coverage)](https://sonarcloud.io/project/overview?id=vivekyarra_blastradius)
[![Bugs](https://sonarcloud.io/api/project_badges/measure?project=vivekyarra_blastradius&metric=bugs)](https://sonarcloud.io/project/overview?id=vivekyarra_blastradius)
[![CI](https://github.com/vivekyarra/blastradius/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vivekyarra/blastradius/actions/workflows/ci.yml)

BlastRadius tells a library maintainer which real projects a release will break, *before* it ships, and has a proven fix waiting by morning. It installs the candidate into the projects that depend on it, runs *their* tests, finds the commit to blame, has Tirion, Sonar's coding agent, write a fix, and only opens a pull request once the broken projects pass again.

[![The morning report: shipping v5.7.0 would break 5 of 48 dependents, with both fixes proven](docs/morning-report.png)](runs/night-2026-12-22g-target-1/morning-report.md)

*What the maintainer wakes up to: a real report from the night of 22 December 2026.*

## See it in two minutes

[Watch the Night Shift demo](https://youtu.be/qulAVqdVn1M).

You need only Node.js 22.18+ and Git. No accounts, no Docker.

```sh
git clone https://github.com/vivekyarra/blastradius && cd blastradius
npm ci && npm run build
node dist/src/cli.js report night-2026-12-22g            # the morning reports, rebuilt from saved evidence
node dist/src/cli.js log night-2026-12-22g-target-1      # every step of the night, with times
node dist/src/cli.js timeline night-2026-12-22g          # how long the run really worked, read from its logs
npm test                                                 # includes a hard kill and resume
```

The rebuilt reports match the saved ones byte for byte: `git status` stays clean. To run a night on your own library, go to [Setup](#setup).

## One wrong letter

On 17 April 2026, `fast-xml-parser` 5.7.0 shipped with this in its type declarations:

```diff
- declare class XMLBuilder {
+ devlare class XMLBuilder {
```

**The library's own suite passed: 311 specs, 0 failures.** Projects that compile against it could no longer build. The same commit, [`869ec8b3`](https://github.com/NaturalIntelligence/fast-xml-parser/commit/869ec8b3588304a3a6aa9f22e38445e06d4547c8), also stopped `@aws-sdk/xml-builder` from parsing responses, because it rejected the `#xD` and `#10` entities the AWS SDK registers.

BlastRadius was pointed at that release with every dependent checked out **as it was on release day**. Nobody told it what to look for.

## What it found

> **Shipping v5.7.0 would break 5 of 48 dependents (155,136,109 weekly downloads)**

| Broken project | On 5.6.0 | On 5.7.0 | With Tirion's fix |
| --- | --- | --- | --- |
| `@aws-sdk/xml-builder` | passes | fails 3 of 3 | passes ([#10](https://github.com/vivekyarra/fast-xml-parser/pull/10)) |
| `@salesforce/agents` | passes | does not build, 3 of 3 | passes ([#9](https://github.com/vivekyarra/fast-xml-parser/pull/9)) |
| `@salesforce/packaging` | passes | does not build, 3 of 3 | passes ([#9](https://github.com/vivekyarra/fast-xml-parser/pull/9)) |
| `@salesforce/source-deploy-retrieve` | passes | does not build, 3 of 3 | passes ([#9](https://github.com/vivekyarra/fast-xml-parser/pull/9)) |
| `@salesforce/source-tracking` | passes | does not build, 3 of 3 | passes ([#9](https://github.com/vivekyarra/fast-xml-parser/pull/9)) |

- **The Judge named the typo unprompted:** an "invalid TypeScript declaration containing `devlare class XMLBuilder`".
- **Both fixes were right on Tirion's first attempt.** Each passed the library's tests, the broken projects and the SonarQube gate, and all 34 compatible projects still passed: 73 of 73 checks.
- **It clears good releases too.** Upstream fixed the typo in 5.7.1, and on 5.7.2 all five projects came out compatible.
- **It finds the same answer again.** [An earlier run](runs/night-2026-12-22e-target-1/morning-report.md) found the same five projects, the same commit, and two fixes that also proved out.

Of 52 projects that used the library, 48 gave a clear answer: 5 broken, 34 compatible, and 9 whose own suites already had failures but gained no new one. The other 4 are listed in the [morning report](runs/night-2026-12-22g-target-1/morning-report.md) with the reason.

## Six hours, unattended

One command, one run: **23:25:29 on 22 December to 05:31:48 on 23 December 2026 (IST). 6 h 6 min in a row, with 0 restarts and 0 lost connections.** The longest gap between two log entries is 4.2 minutes. Check it yourself with `blastradius timeline night-2026-12-22g`.

| Comparison | Projects as of | Result | Evidence |
| --- | --- | --- | --- |
| 5.6.0 → 5.7.0 | 5.7.0's release day | **5 of 48 broken**, both fixes proven | [report](runs/night-2026-12-22g-target-1/morning-report.md), [log](runs/night-2026-12-22g-target-1/log.jsonl) |
| 5.6.0 → 5.7.2 | 5.7.2's release day | 0 of 49 broken | [report](runs/night-2026-12-22g-target-2/morning-report.md), [log](runs/night-2026-12-22g-target-2/log.jsonl) |
| 5.12.1 → `master` | today | not judged in this run, see below | [report](runs/night-2026-12-22g-target-3/morning-report.md), [log](runs/night-2026-12-22g-target-3/log.jsonl) |
| 5.9.3 → 5.10.0 | 5.10.0's release day | 0 of 52 broken | [report](runs/night-2026-12-22g-target-4/morning-report.md), [log](runs/night-2026-12-22g-target-4/log.jsonl) |

**It does not call a release safe without proof.** At 02:04 one of the library's indirect dependencies published a new version, and installs for the third comparison could not find it. BlastRadius marked those projects untested, claimed nothing, and carried on with the next comparison. The installer now asks the registry again when that happens. [The same comparison in an earlier run](runs/night-2026-12-22e-target-3/morning-report.md): 0 of 50 broken.

The run was stopped by hand after the fourth comparison, with a fifth still queued. While it ran, a small script outside BlastRadius cleared Docker's file cache when the 16 GB laptop ran short of memory; it did not touch the work or its results.

## The crew

```mermaid
flowchart LR
  S[Scout<br/>finds dependents] --> R[Runner<br/>tests old vs new]
  R --> J[Judge<br/>whose fault?]
  J --> B[Bisector<br/>which commit?]
  B --> F[Fixer<br/>Tirion writes the patch]
  F --> L{Library's<br/>own tests}
  L -- fail --> F
  L -- pass --> P{Broken projects<br/>pass again?}
  P -- no --> F
  P -- yes --> Q{SonarQube<br/>quality gate}
  Q -- issues --> F
  Q -- pass --> V[Verify<br/>nothing else broke]
  V --> H[Herald<br/>morning report]
  H --> M((Human<br/>merges))
```

| Role | What it does |
| --- | --- |
| **Scout** | Finds npm dependents with real test scripts, and pins each one to the commit it had when the candidate shipped. |
| **Runner** | Installs each project in Docker and runs its tests on the old and the new version. A break must pass on the old version and fail on the new one every time, across repeat runs. |
| **Judge** | An Omega agent groups the failures by cause and decides whether the library, the project, or the environment is to blame. |
| **Bisector** | Walks the library's history with a broken project as the test, until one commit is left. |
| **Fixer** | Tirion, running headless, gets the failure, the culprit's diff, and the code that shows how the broken projects really use the library. It has up to five attempts. |
| **Gatekeeper** | Runs the library's tests, then the broken projects, then the SonarQube quality gate. Any failure goes back to Tirion with the evidence. |
| **Herald** | Writes a morning report from saved evidence only, including what went wrong. |

## Tirion, SonarQube and Omega, working on each other's output

**Tirion writes. SonarQube and the broken projects judge. Omega keeps the night moving.** None of them can finish the job alone: a fix counts only when all three agree.

| Tool | What it does here | Where to see it |
| --- | --- | --- |
| **Tirion**, headless | Writes every library fix, from the failure, the guilty commit and the code of the projects that broke | [prompt](runs/night-2026-12-22g-target-1/fixer/ffb024abe11b4a5c-attempt1.prompt.md) and [session receipt](runs/night-2026-12-22g-target-1/fixer/ffb024abe11b4a5c-attempt1.json) |
| **SonarQube Cloud** | Checks each fix on its pull request. Its issues go straight back to Tirion as the next instruction | [gate result](runs/night-2026-12-22g-target-1/fixer/ffb024abe11b4a5c-gate1.json), [`gatekeeper.ts`](src/crew/gatekeeper.ts) |
| **Omega workflow** | Runs the seven phases and saves a checkpoint after each one, so a killed night continues where it stopped | [`pipeline.ts`](src/crew/pipeline.ts) |
| **Omega work queue** | Leases each project to a worker, retries it, and keeps finished results through a crash | [`job-queue.ts`](src/state/job-queue.ts) |
| **Omega agents** | The Judge decides whose fault a break is; a planner briefs Tirion | [`judge.ts`](src/crew/judge.ts), [verdict](runs/night-2026-12-22g-target-1/judge/f8c0c4a597a9b5f0.json) |
| **Omega sub-agent and sandbox** | Starts Tirion as a sub-agent, with a clean environment and a time limit | [`tirion-worker.ts`](src/crew/tirion-worker.ts) |

The same loop built BlastRadius itself. SonarQube's coverage data showed which lines had no tests, and Tirion read it through the SonarQube MCP server and wrote them: `retest.ts` went from 70.6% to 100%.

## Why passing tests is not enough

An earlier night produced a patch that looked finished. It passed the library's tests and the SonarQube gate, but it only handled `#xD`, the first error in the log. The AWS SDK then failed on `#10`.

That is why the broken projects now sit *inside* the repair loop. A patch that does not fix them never becomes a pull request, and Tirion gets the exact failure back. On the next try it handled both entities.

## Built to be left alone

These are all failures from real unattended runs, not hypotheticals.

| What happened | What BlastRadius does now |
| --- | --- |
| The PC was killed, and later rebooted, mid-run | Resumes from the last checkpoint. Finished jobs are kept, and interrupted ones run again. |
| The internet dropped for 90 minutes and 34 projects "failed" in 13 seconds | Waits for the connection, then repeats only the work it touched, three times at most. |
| Turbo and wireit replayed the old version's cached pass, hiding a real break | Purges those caches at every swap, and never accepts a replayed result as a pass. |
| SonarQube never received GitHub's event for a pull request | Asks again after four minutes and records that it did. |
| A dependency published a new version at 2 AM, and the saved package list did not have it | Asks the registry for a fresh list and installs again. |
| One slow test made a real break look flaky | A third run of the old version breaks the tie. |
| Most projects' latest code needs a newer library than the version being tested | Tests every project as it was on release day. |

## Setup

- Node.js **22.18+**, Git, and a running Docker daemon. The runner needs network access for checkouts and package installs. For a custom Docker installation, set `BLASTRADIUS_DOCKER` to the absolute executable path.
- Run `npm ci`, `npm run build`, and optionally `npm link` to install the `blastradius` command locally. Without linking, use `node dist/src/cli.js` in place of `blastradius`.
- Build the sandbox image: `docker build -t blastradius-runner:2 -f docker/runner.Dockerfile docker`. It adds Node 24, bun, Ruby, zip and browser libraries to the Node 22 image.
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

## Crash safety

Every phase, job, judge finding, bisection probe, repair attempt and verification is checkpointed, and `night` writes a heartbeat with queue counts every five minutes. To try it, start `night --run-id pull-the-plug`, kill the process once a result is saved, and run the same command again. [This log](runs/kill-and-resume/log.jsonl) is from the run killed in the demo: two finished projects were kept. It shows `run.resumed` with the finished jobs retained. `test/pipeline.test.ts` does the same with a hard kill and no Docker. Keep both `paths.stateDir` and `paths.runsDir`, and run only one writer per run ID.

## Safety and limitations

- Third-party dependency installation, builds, and test commands run in Docker. Git operations and Tirion run on the host; review the workspace, configured commands, and credential scope before starting. Docker is not a security boundary for arbitrary hostile workloads.
- BlastRadius never merges a fix. Review the PR, gate, and re-proof evidence yourself. The approval list is the run's recorded state, not a live query of GitHub.
- Tokens are supplied by the environment or tool sign-in, not committed to run artifacts. Check logs before sharing them: third-party commands can print arbitrary data.
- Results cover the configured test suites and refs, not every user or usage pattern. Dependents that already fail, are flaky, time out, or hit a machine fault are excluded from the comparison and listed with the reason. Some configured dependents run only the tests around the code that uses the library, because their full suites need cloud accounts, browsers, or live servers; `night.config.json` shows every such command. Weekly download counts are package downloads, not distinct users; missing counts are not estimated. Incomplete work can leave gaps in the recorded counters.
- Bisection assumes a pass-to-fail transition on first-parent history. The Judge can be wrong, a gate can be unavailable, and a repair can fail to re-prove. An incomplete comparison is not evidence that a release is safe.
- GitHub Actions runs `npm run check` on Node 22.18 and 24. The Node 24 job sends `coverage/lcov.info` to SonarQube Cloud when the repository has `SONAR_TOKEN`. Turn off SonarQube Cloud automatic analysis for this project when enabling CI analysis; automatic analysis cannot import LCOV. The default test suite does not need Docker. Set `BLASTRADIUS_DOCKER_TESTS=1` to opt into the Docker integration test.


## Related work

[Rust Crater](https://github.com/rust-lang/crater), [Node.js CITGM](https://github.com/nodejs/citgm) and DownstreamCI established testing a release against its dependents. BlastRadius adds the rest of the night: blame, bisection, a repair loop that has to satisfy the broken projects, and a report a maintainer can act on.

[MIT](LICENSE)
