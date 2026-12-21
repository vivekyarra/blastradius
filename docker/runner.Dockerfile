# BlastRadius runner: the Node image plus the tools real dependents' test suites reach for.
# Build: docker build -t blastradius-runner:22 -f docker/runner.Dockerfile docker
FROM oven/bun:1 AS bun
FROM node:22-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends zip unzip ruby xz-utils \
  && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && bun --version && zip -v >/dev/null && ruby --version
# System scope has the lowest priority, so a project's own git settings still win.
RUN git config --system user.name 'BlastRadius Runner' \
  && git config --system user.email 'runner@blastradius.invalid' \
  && git config --system --add safe.directory '*'
