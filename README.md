# BlastRadius

BlastRadius is intended to help library maintainers answer which downstream projects would break if they released a candidate commit. The planned workflow compares real dependent test suites against the last release and the candidate.

The Scout can populate the downstream list from npm metadata. The Runner builds both library versions and runs the configured downstream test suites in Docker. The later crew phases (judge through report) still require caller-supplied handlers.

## Setup

Requires Node.js 22.18 or later.

```sh
npm ci
npm run check
node dist/src/cli.js validate-config [path]
```

Omit `path` to validate `blastradius.config.json` in the current directory. If needed, set the optional SonarQube token in the environment as `SONAR_TOKEN`, not in the JSON file. Validation does not contact SonarQube or GitHub.

## Scout and Runner

Run `blastradius scout --limit 10` to add up to 10 dependents with GitHub repositories, real test scripts, and dependency ranges that intersect the baseline major. Scout keeps existing entries and prints the run ID for its decision log.

Pass `config`, `runId`, and handlers for `judge`, `bisect`, `fix`, `verify`, and `report` to `runCrew`. The default Scout phase enqueues the configured dependents and the matrix phase drains the durable queue. Callers can still override either phase. Set a dependent's `skip` to exclude it, `ref` for a fixed checkout, and `subdirectory` with `sparse: true` to install a standalone harness. Its `setup` commands run before installation and `testCommand` defaults to `npm test`.

Running the matrix requires Git, a running Docker daemon, and network access for repositories and installs. Commands run in `node:22-bookworm` by default (`runner.dockerImage` overrides it). Dependent commands get a wall-clock limit from `runner.testTimeoutSeconds`; library builds use `runner.buildTimeoutSeconds` (default: 900 seconds). Each dependent job reuses one Docker named volume for setup, installation, and tests. Library builds use separate volumes and write only the packed tarball back to the host workspace. Full command logs and per-job results are written under the run directory; the target tarballs are cached by SHA under `paths.stateDir/library/tarballs`. Run `npm test` with `BLASTRADIUS_DOCKER_TESTS=1` to include the Docker integration test. The default test suite does not require Docker.

## Run state and logs

Use `blastradius log <runId>` to read a run's log, or add `--follow` to print newly appended events until interrupted. The command uses `paths.runsDir` from the default config.

Phase handlers return JSON. Restart `runCrew` with the same run ID and config to continue from disk. Run IDs use letters, digits, underscores, and hyphens and must start with a letter or digit. Only one process may run a given ID at a time; stop the previous process before restarting. Restart reclaims jobs still leased by the interrupted run without waiting for their visibility timeout.

After an interrupted run has stopped, use `blastradius cleanup <runId>` to prune its unused Docker volumes. This does not remove run state, logs, or cached tarballs.

State under `paths.stateDir` contains workflow checkpoints, completed phase outputs, and Omega queue events. `paths.runsDir` contains human-facing logs and results (one JSON file per completed job, named by the SHA-256 of its key). Keep both directories to resume. Completed phases and acknowledged jobs aren't rerun. A kill before a durable completion can replay in-flight work, so handlers should use stable idempotency keys for external side effects. Live handlers should also keep secrets out of logs and results: `runs/` can be committed.

## License

[MIT](LICENSE)
