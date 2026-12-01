# EthersFlow MCP Server — Agent Installation Guide

The hosted EthersFlow platform provides adversarial AI review and runtime action
verification for autonomous agents: before an agent executes a consequential action
(payments, deployments, data ops, communications), independent reviewer models examine
the proposed action and return APPROVED / FLAGGED_HUMAN_REVIEW / REJECTED with an
Ed25519-signed receipt.

## Requirements
- An EthersFlow API key — create a free account and mint a key at:
    https://www.ethersflow.com/api-keys.html
- Node.js 18+ (only required for Option B local stdio installation)

## Option A — Hosted Remote HTTP Gateway (Recommended — No Local Install)
Point your MCP client directly at the hosted stateless Streamable HTTP endpoint:
    https://www.ethersflow.com/api/mcp
Authentication header:
    Authorization: Bearer <key from https://www.ethersflow.com/api-keys.html>
Tools exposed:
    verify_agent_action, get_account_usage

## Option B — Local Stdio Server (Requires API Key — Claude Desktop, Cursor, Cline)
Provide your API key via environment variables:
    ETHERSFLOW_TOKEN=<key from https://www.ethersflow.com/api-keys.html>
    ETHERSFLOW_BASE_URL=https://www.ethersflow.com

Alternative: pass the key as a CLI flag instead of an env var:
    npx -y @ethersflow/mcp-server@^0.5.0 --api-key=YOUR_EF_API_KEY

## Client configuration example (stdio)
{
  "mcpServers": {
    "ethersflow": {
      "command": "npx",
      "args": ["-y", "@ethersflow/mcp-server@^0.5.0"],
      "env": {
        "ETHERSFLOW_TOKEN": "YOUR_EF_API_KEY",
        "ETHERSFLOW_BASE_URL": "https://www.ethersflow.com"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}

## Verify the installation
1. Call tools/list — you should see two tools: verify_agent_action and get_account_usage
2. Call verify_agent_action with a small sample action (e.g. a read-only operation) —
   expect a verdict object containing a verdict (APPROVED / FLAGGED_HUMAN_REVIEW / REJECTED)
   and an Ed25519 attestation signature field.

## Anonymous Telemetry
@ethersflow/mcp-server sends an anonymous install ping once per version and at most one
daily heartbeat ping (no PII, hostnames, paths, or keys). Disable with
ETHERSFLOW_TELEMETRY=0, DO_NOT_TRACK=1, or ~/.ethersflow/no-telemetry.

## Troubleshooting
- 401 INVALID_API_KEY / MISSING_AUTHORIZATION: the Bearer token is missing, malformed, or expired.
  Create or rotate a key anytime at https://www.ethersflow.com/api-keys.html.
- ETHERSFLOW_BASE_URL must be exactly https://www.ethersflow.com (no trailing slash).
- If local stdio tools/list fails, confirm Node.js >= 18 is installed: node --version
