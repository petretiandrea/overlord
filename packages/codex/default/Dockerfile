FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends git gh ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @openai/codex @anthropic-ai/claude-code

# `gh` must authenticate through Overlord even when a login shell resets PATH: keep the real binary
# aside and put a shim first in the default PATH. Without OVERLORD_GITHUB_ACCESS it is plain gh.
COPY gh-shim.sh /usr/local/bin/gh
RUN mkdir -p /usr/local/lib/gh \
    && mv /usr/bin/gh /usr/local/lib/gh/gh \
    && chmod 755 /usr/local/bin/gh
