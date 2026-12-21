# Run artifacts

`blastradius night --run-id <id>` writes the run's JSONL event log, saved findings and results, and morning reports here by default. For a multi-target night, each comparison has its own `<id>-target-N/` directory. No completed overnight run is included in this directory by default.

Machine checkpoints and the durable queue live separately in `.blastradius/state/`; keep both locations to resume. Review third-party test output before sharing or committing any generated run artifacts.
