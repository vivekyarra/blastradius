# BlastRadius

BlastRadius is intended to help library maintainers answer which downstream projects would break if they released a candidate commit. The planned workflow compares real dependent test suites against the last release and the candidate.

**Status: the resumable crew is wired up, but the real agents are not built yet.** The CLI validates configuration and reads run logs; it does not run downstream tests.

## Setup

Requires Node.js 22.18 or later.

```sh
npm ci
npm run check
node dist/src/cli.js validate-config [path]
```

Omit `path` to validate `blastradius.config.json` in the current directory. If needed, set the optional SonarQube token in the environment as `SONAR_TOKEN`, not in the JSON file. Validation does not contact SonarQube or GitHub.

## Run state and logs

Use `blastradius log <runId>` to read a run's log, or add `--follow` to print newly appended events until interrupted. The command uses `paths.runsDir` from the default config.

`runCrew` takes a config, a run ID, and seven async phase handlers that return JSON. Restart it with the same run ID and config to continue from disk. Run IDs use letters, digits, underscores, and hyphens and must start with a letter or digit. Only one process may run a given ID at a time; stop the previous process before restarting. Restart reclaims jobs still leased by the interrupted run without waiting for their visibility timeout.

State under `paths.stateDir` contains workflow checkpoints, completed phase outputs, and Omega queue events. `paths.runsDir` contains human-facing logs and results (one JSON file per completed job, named by the SHA-256 of its key). Keep both directories to resume. Completed phases and acknowledged jobs aren't rerun. A kill before a durable completion can replay in-flight work, so handlers should use stable idempotency keys for external side effects. Live handlers should also keep secrets out of logs and results: `runs/` can be committed.

## License

[MIT](LICENSE)
