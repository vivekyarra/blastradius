# BlastRadius runner: the Node image plus the tools and browser libraries real dependents' test suites reach for.
# Build: docker build -t blastradius-runner:3 -f docker/runner.Dockerfile docker
FROM oven/bun:1 AS bun
FROM node:24-bookworm AS node24
FROM node:22-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends zip unzip ruby xz-utils \
  && npx --yes playwright@1 install-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && bun --version && zip -v >/dev/null && ruby --version
# Node 22 stays the default; dependents that require Node 24 opt in with "nodeMajor": 24.
COPY --from=node24 /usr/local/bin/node /opt/node24/bin/node
COPY --from=node24 /usr/local/lib/node_modules /opt/node24/lib/node_modules
RUN cd /opt/node24/bin \
  && ln -s ../lib/node_modules/npm/bin/npm-cli.js npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx \
  && ln -s ../lib/node_modules/corepack/dist/corepack.js corepack \
  && PATH=/opt/node24/bin:$PATH node -p 'process.versions.node' && PATH=/opt/node24/bin:$PATH npm --version
# System scope has the lowest priority, so a project's own git settings still win.
RUN git config --system user.name 'BlastRadius Runner' \
  && git config --system user.email 'runner@blastradius.invalid' \
  && git config --system --add safe.directory '*'
