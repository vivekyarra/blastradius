# Run artifacts

Everything here was written by BlastRadius on 22 and 23 December 2026. Times inside the logs are UTC; IST is 5 h 30 min ahead.

| Folder | Comparison | Result |
| --- | --- | --- |
| [`night-2026-12-22g-target-1`](night-2026-12-22g-target-1/morning-report.md) | 5.6.0 → 5.7.0 | 5 of 48 broken, both fixes proven |
| [`night-2026-12-22g-target-2`](night-2026-12-22g-target-2/morning-report.md) | 5.6.0 → 5.7.2 | 0 of 49 broken |
| [`night-2026-12-22g-target-3`](night-2026-12-22g-target-3/morning-report.md) | 5.12.1 → `master` | not judged: a dependency published mid-run could not be installed |
| [`night-2026-12-22g-target-4`](night-2026-12-22g-target-4/morning-report.md) | 5.9.3 → 5.10.0 | 0 of 52 broken |
| [`night-2026-12-22e-target-1`](night-2026-12-22e-target-1/morning-report.md) | 5.6.0 → 5.7.0 | 5 of 47 broken, both fixes proven |
| [`night-2026-12-22e-target-2`](night-2026-12-22e-target-2/morning-report.md) | 5.6.0 → 5.7.2 | 0 of 45 broken |
| [`night-2026-12-22e-target-3`](night-2026-12-22e-target-3/morning-report.md) | 5.12.1 → `master` | 0 of 50 broken (false-alarm check) |
| [`night-2026-12-22f-target-1`](night-2026-12-22f-target-1/log.jsonl) | 5.8.0 → 5.9.0 | follow-on run, log only |
| [`kill-and-resume`](kill-and-resume/log.jsonl) | 5.6.0 → 5.7.2, 8 projects | short separate run, killed and restarted for the demo, stopped after filming |

The six-hour run is `night-2026-12-22g`: read its four `log.jsonl` files in order for the full timeline. `night-2026-12-22e` and `f` are an earlier night: every line has a timestamp, the agent, the phase and what happened. `results/` holds one verdict per project, `target.json` the versions that were compared, and `judge/`, `bisect.json`, `fixer/` and `verify/` hold the evidence behind each fix.

The raw test output of every project (`jobs/`, large third-party logs) is left out. The reports were rebuilt from the saved results after the run with a newer version of the report code; the logs and results are untouched.

`blastradius night --run-id <id>` writes here by default, one `<id>-target-N/` folder per comparison. Checkpoints and the queue live in `.blastradius/state/`; keep both to resume. Review test output before sharing it, because third-party commands can print anything.
