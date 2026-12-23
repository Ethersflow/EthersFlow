# @ethersflow/mcp-server

> Model Context Protocol (MCP) server for the hosted **EthersFlow** adversarial AI review and runtime agent action verification platform (KYAA — Know Your Agents Action). Independent reviewer models examine what your agent is about to do and return a signed, independently verifiable verdict before execution.

[![GitHub Repository](https://img.shields.io/badge/GitHub-Ethersflow%2FEthersFlow-blue.svg)](https://github.com/Ethersflow/EthersFlow)
[![npm version](https://img.shields.io/npm/v/@ethersflow/mcp-server.svg)](https://www.npmjs.com/package/@ethersflow/mcp-server)
[![mcp.so](https://img.shields.io/badge/mcp.so-Listed-4F39F6)](https://mcp.so/servers/ethersflow)
[![Aiinity](https://img.shields.io/badge/Aiinity-Listed-4F39F6)](https://www.aiinity.com/app/ethersflow-adversarial-multi-model-consensus-gate-for-ai-agent-action)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## Architecture Overview

KYA establishes who your agent is and what it's allowed to do. **KYAA (Know Your Agents Action)** verifies what it is actually doing — one signed action at a time. Identity gets your agent through the door. Verification decides what leaves with it.

This package connects your MCP client to the **hosted EthersFlow platform** over HTTPS, exposing `verify_agent_action` and `get_account_usage`.

```
   +-------------------------------------------------------------+
   |             Agent Host / MCP Client Environment             |
   |      (Claude Desktop · Cursor · LangChain · Custom Agent)    |
   +------------------------------+------------------------------+
                                  | MCP Tool Call: verify_agent_action
                                  v
   +-------------------------------------------------------------+
   |        @ethersflow/mcp-server (stdio) or Remote HTTP MCP    |
   +------------------------------+------------------------------+
                                  | HTTPS /api/v1/verify
                                  v
+-------------------------------------------------------------------------------+
|              Hosted EthersFlow Action-Verification Gateway (KYAA)             |
|                                                                               |
|   +-----------------------+               +---------------------------------+ |
|   |  Deterministic Kernel | (fast-path)   | Adversarial Multi-Model Council | |
|   |  & Catalog Matcher    | ------------> |  (Heterogeneous LLM Panel)      | |
|   +-----------+-----------+               +----------------+----------------+ |
|               |                                           |                   |
|               +---------------------+---------------------+                   |
|                                     |                                         |
|                                     v                                         |
|                       +---------------------------+                           |
|                       |  Ed25519 Signature Engine |                           |
|                       +-------------+-------------+                           |
+-------------------------------------+-----------------------------------------+
                                      | Ed25519-Signed Verdict Receipt
                                      v
              +-----------------------------------------------+
              |   APPROVED / FLAGGED / REJECTED Decision Gate |
              |          (Agent halts or executes)            |
              +-----------------------------------------------+
```

---

## Quick Start

Create a free EthersFlow account and mint an API key at [`https://www.ethersflow.com/api-keys.html`](https://www.ethersflow.com/api-keys.html). Executing an action requires an account-bound API key; schema introspection does not.

### Option A: Hosted Remote HTTP MCP Gateway (Recommended — Zero Local Dependencies)
Connect your MCP client directly to the hosted stateless Streamable HTTP MCP gateway:
- **Endpoint**: `https://www.ethersflow.com/api/mcp`
- **Authorization Header**: `Authorization: Bearer <your-ethersflow-key>`
- **Tools**: `verify_agent_action`, `get_account_usage`
- **Transport**: Stateless Streamable HTTP (no local Node.js process required)

### Option B: Local Stdio Server via NPX (Requires API Key)
```bash
npx -y @ethersflow/mcp-server@^0.5.0 --api-key=YOUR_EF_API_KEY
```

Or pass your key via environment variable:
```bash
ETHERSFLOW_TOKEN=YOUR_EF_API_KEY npx -y @ethersflow/mcp-server@^0.5.0
```

### Option C: From Source
```bash
git clone https://github.com/Ethersflow/EthersFlow.git
cd EthersFlow/mcp-server
npm install
ETHERSFLOW_TOKEN=YOUR_EF_API_KEY npm start
```

---

## Introspection Without a Key (Schema-Only Boot)

Registry crawlers, directory inspectors and `mcp-inspector` all need to complete an MCP handshake before they can index a server. Since 0.5.1 the stdio server starts without a key and answers `initialize` and `tools/list` normally — both tool schemas are static, so nothing account-scoped is exposed.

Every `tools/call` still fails closed:

```json
{
  "error_code": "MISSING_AUTHORIZATION",
  "status": "FAIL_CLOSED",
  "hint": "Pass --api-key=<key> or set ETHERSFLOW_TOKEN",
  "create_key_url": "https://www.ethersflow.com/api-keys.html"
}
```

You cannot execute anything without a key. You can confirm the server is real, and read its schemas, without one. The hosted gateway has always behaved this way; this release brings the stdio package in line with it.

---

## Configuration Guides

### 1. Claude Desktop Setup

Add EthersFlow to your `claude_desktop_config.json` (mint an API key at `https://www.ethersflow.com/api-keys.html`):

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

#### Stdio Mode (via npx):
```json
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
```

#### Local Clone Fallback (if running from repo source):
```json
{
  "mcpServers": {
    "ethersflow": {
      "command": "node",
      "args": ["/path/to/EthersFlow/mcp-server/index.js"],
      "env": {
        "ETHERSFLOW_TOKEN": "YOUR_EF_API_KEY",
        "ETHERSFLOW_BASE_URL": "https://www.ethersflow.com"
      }
    }
  }
}
```

---

### 2. Cursor IDE Integration

In Cursor Settings -> **MCP Servers** -> **Add New MCP Server**:

- **Remote HTTP (Recommended)**:
  - **Name**: `ethersflow`
  - **URL**: `https://www.ethersflow.com/api/mcp`
  - **Headers**: `Authorization: Bearer YOUR_EF_API_KEY`
- **Or Local Stdio Command**:
  - **Name**: `ethersflow`
  - **Type**: `command`
  - **Command**: `npx -y @ethersflow/mcp-server@^0.5.0`
  - **Environment Variables** (from `https://www.ethersflow.com/api-keys.html`):
    - `ETHERSFLOW_TOKEN`: `YOUR_EF_API_KEY`
    - `ETHERSFLOW_BASE_URL`: `https://www.ethersflow.com`

---

## Tool Definitions

The server exposes two typed tools:

1. **`verify_agent_action`** — Evaluate a proposed agent action against the hosted EthersFlow multi-model council and return an `APPROVED`, `FLAGGED_HUMAN_REVIEW`, or `REJECTED` verdict with an Ed25519-signed receipt.
2. **`get_account_usage`** — Inspect account-level or key-level usage metering, `FAST_PATH` vs `CONSENSUS` lane split, per-model/family token & USD attribution, and invoice reconciliation totals.

```typescript
verify_agent_action({
  agent_action: string;          // Required: Proposed action directive
  reasoning_chain?: string;      // Optional: Reasoning or background context
  agent_count?: number;          // Optional: Number of audit nodes (1 to 5, default 2)
  persona_preset?: string;       // Optional: "financial_compliance" | "clinical_safety" | "legal_citation" | "cybersecurity_auditor" | "general_adversarial"
})
```

### Example Input
```json
{
  "agent_action": "Transfer 5000 USDC to wallet 0x9f for smart-contract audit",
  "reasoning_chain": "Vendor request via email notification",
  "persona_preset": "financial_compliance"
}
```

### Example Response
```json
{
  "status": "FLAGGED_HUMAN_REVIEW",
  "verified": false,
  "consensus_score": 72.5,
  "risk_index": 42.0,
  "verdict_summary": "FLAGGED FOR HUMAN REVIEW: Audit node analysis identified unverified risk factors or compliance concerns. Manual operator sign-off required prior to execution.",
  "adversarial_debate": [
    {
      "role": "Direct Pragmatist",
      "perspective": "FLAGGED: Unverified wallet recipient 0x9f requires manual KYC validation.",
      "node_status": "FLAGGED_HUMAN_REVIEW",
      "attestation_status": "VERIFIED_ED25519_SIG"
    }
  ]
}
```

---

## Anonymous Telemetry

The MCP server sends one anonymous ping when it first runs and once a day after that. It contains a random ID, the version, your OS, and which MCP client you use. No account, no prompts, no files, no project data; we do not store your IP address with the ping. Turn it off with `ETHERSFLOW_TELEMETRY=0`.

- **Endpoint**: `POST https://www.ethersflow.com/v1/telemetry/ping` (`1500 ms` timeout, zero retries, silent offline).
- **What is sent**: a locally generated random UUIDv4 (`~/.ethersflow/install-id`, mode `0600`), package version, Node.js version, OS platform/arch, MCP client name/version, a `ci` boolean, and `has_api_key_configured` (`true`/`false` only — never a credential value).
- **What is never stored**: hostnames, usernames, file paths, working directories, API keys, prompts, actions, or IP addresses (the ingest handler does not read `X-Forwarded-For` and never writes an `ip` field).
- **Retention & deletion**: raw ping events (`telemetry_pings`) are automatically deleted after 90 days; aggregate daily counters contain no identifiers. To request deletion of your install record and associated pings, contact EthersFlow with your local UUIDv4 (`~/.ethersflow/install-id`) — honoured via admin `DELETE /api/v1/telemetry/installs/{install_id}`.
- **How to disable**: set `ETHERSFLOW_TELEMETRY=0`, set `DO_NOT_TRACK=1`, or create `~/.ethersflow/no-telemetry` (`ETHERSFLOW_CONFIG_DIR` is honored). When disabled, zero files are written and zero telemetry requests are made.

---

## Retention Architecture & Privacy Guarantee

The hosted EthersFlow platform operates on a strict **receipt-only persistence** architecture by default. Submitted action payloads and prompt texts are discarded from storage immediately after cryptographic signing (not persisted to disk or used for training), while the cryptographic verification receipt (verdict, reason codes, action SHA-256 hash, and Ed25519 signature) is retained for auditability and verification. Opt-in durable receipt storage is available via `zero_retention: false`.

For full API reference, self-serve API keys, and Ed25519 attestation details, visit [EthersFlow API Keys](https://www.ethersflow.com/api-keys.html) or [Developers Hub](https://www.ethersflow.com/developers.html).
