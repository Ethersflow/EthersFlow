# EthersFlow MCP Server — container image
# Used by directory inspectors (Glama, Docker MCP Catalog) and self-hosted runs.
#
#   docker build -t ethersflow/mcp-server .
#   docker run --rm -i -e ETHERSFLOW_TOKEN=<key> ethersflow/mcp-server
#
# The image starts without a key in schema-only mode so registry inspectors can
# complete initialize + tools/list. Tool execution stays fail-closed.

FROM node:20-alpine

LABEL org.opencontainers.image.title="EthersFlow MCP Server"
LABEL org.opencontainers.image.description="Pre-execution action verification for AI agents: signed APPROVED / FLAGGED_HUMAN_REVIEW / REJECTED verdicts before tool calls execute."
LABEL org.opencontainers.image.source="https://github.com/Ethersflow/EthersFlow"
LABEL org.opencontainers.image.url="https://www.ethersflow.com"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production \
    ETHERSFLOW_BASE_URL=https://www.ethersflow.com \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY index.js telemetry.js ./

# MCP servers speak JSON-RPC over stdio by default.
ENTRYPOINT ["node", "index.js"]
