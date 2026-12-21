# BlastRadius

BlastRadius is intended to help library maintainers answer which downstream projects would break if they released a candidate commit. The planned workflow compares real dependent test suites against the last release and the candidate.

**Status: scaffold only, agents not built yet.** The CLI only validates configuration; it does not run downstream tests.

## Setup

Requires Node.js 22.18 or later.

```sh
npm ci
npm run check
node dist/src/cli.js validate-config [path]
```

Omit `path` to validate `blastradius.config.json` in the current directory. If needed, set the optional SonarQube token in the environment as `SONAR_TOKEN`, not in the JSON file. Validation does not contact SonarQube or GitHub.

## License

[MIT](LICENSE)
