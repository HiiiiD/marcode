# A machine for Marcode's Docker sandboxes: Linux with glibc, a normal user who can sudo, and the agents.
FROM node:22-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends sudo git curl ca-certificates procps util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @anthropic-ai/claude-code @openai/codex \
  && echo 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node
USER node
WORKDIR /home/node
CMD ["sleep", "infinity"]
