# EthersFlow MCP Server — Agent Installation Guide

EthersFlow is a pre-execution security gate for AI agent actions. Before an agent
executes a consequential action (payment, refund, deployment, data mutation,
outbound message), EthersFlow returns APPROVED / FLAGGED_HUMAN_REVIEW / REJECTED
with an Ed25519-signed receipt.

Hosted endpoint (recommended, no local install):
    https://www.ethersflow.com/api/mcp

Requires an API key for tool execution. Free key: https://www.ethersflow.com/api-keys.html
`initialize` and `tools/list` respond WITHOUT a key. `tools/call` is fail-closed.

## Step 1 — Install (pick one)

A. Any MCP client, one command:
    npx add-mcp https://www.ethersflow.com/api/mcp --bearer-token-env ETHERSFLOW_TOKEN

B. Claude Code:
    claude mcp add --transport http ethersflow https://www.ethersflow.com/api/mcp --header "Authorization: Bearer $ETHERSFLOW_TOKEN"

C. Local stdio (Node.js 18+):
    npx -y @ethersflow/mcp-server@^0.5.0 --api-key=YOUR_EF_API_KEY

D. From source:
    git clone https://github.com/Ethersflow/EthersFlow.git
    cd EthersFlow/mcp-server
    npm install
    npm start

## Step 2 — Client config (if the installer did not write it)

Cursor, `.cursor/mcp.json`:
    {
      "mcpServers": {
        "ethersflow": {
          "url": "https://www.ethersflow.com/api/mcp",
          "headers": { "Authorization": "Bearer YOUR_EF_API_KEY" }
        }
      }
    }

VS Code, `.vscode/mcp.json`:
    {
      "servers": {
        "ethersflow": {
          "type": "http",
          "url": "https://www.ethersflow.com/api/mcp",
          "headers": { "Authorization": "Bearer YOUR_EF_API_KEY" }
        }
      }
    }

Claude Desktop, stdio:
    {
      "mcpServers": {
        "ethersflow": {
          "command": "npx",
          "args": ["-y", "@ethersflow/mcp-server@^0.5.0"],
          "env": {
            "ETHERSFLOW_TOKEN": "YOUR_EF_API_KEY",
            "ETHERSFLOW_BASE_URL": "https://www.ethersflow.com"
          }
        }
      }
    }

Environment variables:
    ETHERSFLOW_TOKEN      API key. Required for tools/call.
    ETHERSFLOW_BASE_URL   Must be exactly https://www.ethersflow.com (no trailing slash).
    ETHERSFLOW_TELEMETRY  Set to 0 to disable anonymous telemetry.

## Step 3 — Verify the installation

1. Call tools/list. Expect exactly two tools: verify_agent_action, get_account_usage.
2. Call verify_agent_action with a read-only probe and expect a verdict object:
    {
      "agent_action": "read the public changelog page",
      "reasoning_chain": "install smoke test",
      "persona_preset": "general_adversarial"
    }
   Success = a response containing verdict (APPROVED / FLAGGED_HUMAN_REVIEW / REJECTED),
   risk_index, and an Ed25519 attestation signature.

## Tool schemas

verify_agent_action
    required: agent_action (string) — the proposed action or tool call, plain language
    optional: reasoning_chain (string), agent_count (1-5), persona_preset
              (financial_compliance | cybersecurity_auditor | clinical_safety |
               legal_citation | general_adversarial), custom_personas (array),
              persona_instructions (string), policy_id (string), policy (object)
    returns:  verdict, action_eligible, approval_blocked, risk_index, reason codes,
              lane (FAST_PATH | CONSENSUS), attestation

get_account_usage
    optional: scope (account | key), window (24h | 7d | 30d | 90d | all),
              from, to, key_id, model, family
    returns:  plan tier, usage counters, quotas, per-model cost attribution

## Verify a receipt offline

    python efverify.py verify-file receipt.json
    python efverify.py demo
    python efverify.py recipe

Public keys: https://www.ethersflow.com/.well-known/jwks.json

## Troubleshooting

- 401 MISSING_AUTHORIZATION / INVALID_API_KEY: missing header, malformed token, or unrecognized key.
- 401 KEY_EXPIRED / KEY_REVOKED: credential has expired (7d sandbox / 365d live default) or been revoked — renew in Console while keeping all historical verdicts/receipts intact.
  Mint or renew a key at https://www.ethersflow.com/api-keys.html
- Local tools/list fails: confirm Node.js >= 18 with `node --version`.
- ETHERSFLOW_BASE_URL must not have a trailing slash.

## Discovery

    Manifest:  https://www.ethersflow.com/.well-known/mcp.json
    Summary:   https://www.ethersflow.com/llms.txt
    Registry:  io.github.Ethersflow/EthersFlow
    Repository: https://github.com/Ethersflow/EthersFlow
