FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci
COPY tsconfig.json tsconfig.*.json eslint.config.js ./
COPY src ./src
COPY ui ./ui
# The console bundles the manual at build time; without these files its pages are silently empty.
COPY docs/manual ./docs/manual
RUN npm run build

FROM docker:29-cli AS docker-cli
FROM docker:29-dind AS docker-plugin

FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git gh openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @openai/codex@0.164.0

WORKDIR /app
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-plugin /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=build /app /app
COPY deploy/overlord-entrypoint.sh /usr/local/bin/overlord-entrypoint
COPY deploy/bootstrap-orchestration.mjs /app/deploy/bootstrap-orchestration.mjs
COPY deploy/orchestration.json /etc/overlord/orchestration.json
RUN sed -i 's/\r$//' /usr/local/bin/overlord-entrypoint \
    && chmod 755 /usr/local/bin/overlord-entrypoint

ENV NODE_ENV=production \
    OVERLORD_DATA_DIR=/overlord/data \
    HOST=0.0.0.0 \
    PORT=3000
EXPOSE 3000
ENTRYPOINT ["overlord-entrypoint"]
