# Agent image for the kind contract suite (ADR 0013): a toolchain base with a numeric non-root user,
# which is all Pod Security `restricted` needs. Not the release agent image.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends util-linux procps \
    && rm -rf /var/lib/apt/lists/*
USER 1000:1000
