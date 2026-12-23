#!/usr/bin/env node
/**
 * @ethersflow/mcp-server — Executable Model Context Protocol (MCP) Server
 * Exposes `verify_agent_action` and `get_account_usage` tools for Claude Desktop, Cursor, and any MCP client.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { sendAnonymousTelemetry } from "./telemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let SERVER_VERSION = "0.5.0";
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
    SERVER_VERSION = pkg.version.trim();
  }
} catch {}

// Parse CLI args (e.g. --api-key=xyz, --base-url=http://...)
const args = process.argv.slice(2);
let cliApiKey = "";
let cliBaseUrl = "";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg.startsWith("--api-key=")) cliApiKey = arg.split("=")[1];
  else if (arg === "--api-key" && args[i + 1]) cliApiKey = args[++i];
  else if (arg.startsWith("--token=")) cliApiKey = arg.split("=")[1];
  else if (arg === "--token" && args[i + 1]) cliApiKey = args[++i];
  else if (arg.startsWith("--base-url=")) cliBaseUrl = arg.split("=")[1];
  else if (arg === "--base-url" && args[i + 1]) cliBaseUrl = args[++i];
}

const ETHERSFLOW_API_URL = (cliBaseUrl || process.env.ETHERSFLOW_BASE_URL || process.env.ETHERSFLOW_API_URL || "https://www.ethersflow.com").replace(/\/$/, "");
let activeApiKey = cliApiKey || process.env.ETHERSFLOW_TOKEN || process.env.ETHERSFLOW_API_KEY || "";

const server = new Server(
  {
    name: "EthersFlow",
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "verify_agent_action",
        description: "Gate and verify autonomous AI agent action decisions (e.g. trades, emails, claims, API calls, wallet transfers) via the hosted EthersFlow multi-model verification platform before execution.",
        inputSchema: {
          type: "object",
          properties: {
            agent_action: {
              type: "string",
              description: "The proposed action or decision the autonomous agent intends to take.",
            },
            reasoning_chain: {
              type: "string",
              description: "Optional internal reasoning chain or context supporting the decision.",
            },
            ticket_id: {
              type: "string",
              description: "Optional structured support, change, or approval ticket anchor (e.g. TKT-1042, SUP-4410, JIRA-42).",
            },
            po_number: {
              type: "string",
              description: "Optional structured purchase order anchor (e.g. PO-8841).",
            },
            invoice_id: {
              type: "string",
              description: "Optional structured invoice anchor (e.g. INV-204).",
            },
            evidence_anchors: {
              type: "array",
              items: { type: "string" },
              description: "Optional list of additional ticket, PO, invoice, or incident anchor IDs.",
            },
            context: {
              type: "object",
              description: "Optional structured context or evidence payload (e.g. { amount, currency, vendor_id, ticket_id, po_number, invoice_id }).",
            },
            agent_count: {
              type: "number",
              description: "Number of adversarial audit nodes (1 to 5, default 2).",
            },
            persona_preset: {
              type: "string",
              description: "Built-in audit preset (clinical_safety, financial_compliance, legal_citation, cybersecurity_auditor, general_adversarial) or a registered custom persona ID/slug.",
            },
            custom_personas: {
              type: "array",
              description: "Optional inline array of custom analyst roles or persona objects ({ role, instructions }) for flexible domain reviews.",
            },
            persona_instructions: {
              type: "string",
              description: "Optional inline custom instructions appended to all council auditor system prompts.",
            },
            scope_hint: {
              type: "string",
              description: "Optional domain or task scope hint (e.g. 'clinical_safety', 'financial_compliance', 'legal_citation', 'cybersecurity_auditor').",
            },
            scope_grant: {
              type: "object",
              description: "Platform-registered cryptographic scope grant ({ grant_id, grant_signature }) provisioned via POST /api/v1/scope-grants. Self-attested or unregistered grants fail closed (FORGED_OR_UNREGISTERED_SCOPE_GRANT).",
            },
            policy_id: {
              type: "string",
              description: "Optional system or custom policy ID to evaluate against.",
            },
            policy: {
              type: "object",
              description: "Optional inline custom policy rules object (max_amount_usd, blocked_verbs, blocked_keywords, allowed_domains, blocked_domains, require_ticket_anchor, custom_instructions).",
            },
            grounding_enabled: {
              type: "boolean",
              description: "Enable hybrid fact grounding check.",
            },
            zero_retention: {
              type: "boolean",
              description: "Enforce zero data retention (ZDR).",
            },
          },
          required: ["agent_action"],
        },
      },
      {
        name: "get_account_usage",
        description: "Inspect account-level or key-level EthersFlow usage metering, lane split (FAST_PATH vs CONSENSUS), per-model/family token & USD cost attribution, and invoice reconciliation totals using your single EthersFlow API key (zero provider keys required).",
        inputSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              enum: ["account", "key"],
              description: "Roll up across all keys in the account (default: account) or restrict to the calling key (key).",
            },
            window: {
              type: "string",
              enum: ["24h", "7d", "30d", "90d", "all"],
              description: "Predefined lookback window (default: 30d).",
            },
            from: {
              type: "string",
              description: "Optional ISO-8601 start date or timestamp (e.g. 2026-11-01).",
            },
            to: {
              type: "string",
              description: "Optional ISO-8601 end date or timestamp.",
            },
            key_id: {
              type: "string",
              description: "Optional specific key_id belonging to your account.",
            },
            model: {
              type: "string",
              description: "Optional model ID filter (e.g. qwen/qwen3.8-27b).",
            },
            family: {
              type: "string",
              description: "Optional model family filter (e.g. qwen, gpt-oss, nemotron).",
            },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const toolName = request.params.name;
  const toolArgs = request.params.arguments || {};

  if (toolName === "get_account_usage") {
    if (!activeApiKey) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: "Missing Authorization",
                error_code: "MISSING_AUTHORIZATION",
                status: "FAIL_CLOSED",
                message:
                  "No EthersFlow API key was supplied to this MCP server. Tool schemas are served without authentication; tool execution requires a key.",
                hint:
                  "Pass --api-key=<key> or set ETHERSFLOW_TOKEN, or connect to the hosted gateway at https://www.ethersflow.com/api/mcp with an Authorization: Bearer header.",
                create_key_url: "https://www.ethersflow.com/api-keys.html",
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    try {
      const sp = new URLSearchParams();
      if (toolArgs.scope) sp.set("scope", String(toolArgs.scope));
      if (toolArgs.window) sp.set("window", String(toolArgs.window));
      if (toolArgs.from) sp.set("from", String(toolArgs.from));
      if (toolArgs.to) sp.set("to", String(toolArgs.to));
      if (toolArgs.key_id) sp.set("key_id", String(toolArgs.key_id));
      if (toolArgs.model) sp.set("model", String(toolArgs.model));
      if (toolArgs.family) sp.set("family", String(toolArgs.family));
      const qs = sp.toString();
      const url = `${ETHERSFLOW_API_URL}/api/v1/usage${qs ? `?${qs}` : ""}`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${activeApiKey}`,
          "User-Agent": `EthersFlow-MCP-Server/${SERVER_VERSION}`,
        },
      });
      const text = await response.text();
      let outputText = text;
      try {
        outputText = JSON.stringify(JSON.parse(text), null, 2);
      } catch {}
      return {
        content: [{ type: "text", text: outputText }],
        isError: !response.ok,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `EthersFlow Usage Query Failed: ${err.message}` }],
        isError: true,
      };
    }
  }

  if (!["verify_agent_action", "ethersflow_verify_agent_action", "ethersflow_consensus_evaluate", "ethersflow_red_team_audit"].includes(toolName)) {
    throw new Error(`Tool not found: ${toolName}`);
  }

  const actionText = toolArgs.agent_action || toolArgs.action || toolArgs.query || toolArgs.prompt || "";
  if (!actionText) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            verdict: "REJECTED",
            status: "REJECTED",
            verified: false,
            action_eligible: false,
            approval_blocked: true,
            human_review_required: false,
            policy_status: "FAIL",
            evidence_status: "MISSING",
            consensus_score: 0.0,
            risk_index: 100.0,
            reason_codes: ["MISSING_AGENT_ACTION"],
            error: "Missing required argument 'agent_action' (or 'action' / 'query').",
            error_code: "MISSING_AGENT_ACTION"
          }, null, 2),
        },
      ],
      isError: true,
    };
  }

  if (!activeApiKey) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: "Missing Authorization",
              error_code: "MISSING_AUTHORIZATION",
              status: "FAIL_CLOSED",
              message:
                "No EthersFlow API key was supplied to this MCP server. Tool schemas are served without authentication; tool execution requires a key.",
              hint:
                "Pass --api-key=<key> or set ETHERSFLOW_TOKEN, or connect to the hosted gateway at https://www.ethersflow.com/api/mcp with an Authorization: Bearer header.",
              create_key_url: "https://www.ethersflow.com/api-keys.html",
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  try {
    const url = `${ETHERSFLOW_API_URL}/api/v1/verify`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeApiKey}`,
        "User-Agent": `EthersFlow-MCP-Server/${SERVER_VERSION}`,
      },
      body: JSON.stringify({
        agent_action: actionText,
        reasoning_chain: toolArgs.reasoning_chain || (typeof toolArgs.context === "string" ? toolArgs.context : ""),
        ticket_id: toolArgs.ticket_id,
        po_number: toolArgs.po_number,
        invoice_id: toolArgs.invoice_id,
        evidence_anchors: Array.isArray(toolArgs.evidence_anchors) ? toolArgs.evidence_anchors : undefined,
        context: typeof toolArgs.context === "object" ? toolArgs.context : undefined,
        scope_grant: toolArgs.scope_grant,
        agent_count: toolArgs.agent_count !== undefined ? toolArgs.agent_count : 2,
        persona_preset: toolArgs.persona_preset,
        custom_personas: toolArgs.custom_personas,
        persona_instructions: toolArgs.persona_instructions,
        scope_hint: toolArgs.scope_hint || toolArgs.scope || toolArgs.hint,
        policy_id: toolArgs.policy_id,
        policy: toolArgs.policy,
        grounding_enabled: toolArgs.grounding_enabled !== undefined ? toolArgs.grounding_enabled : true,
        zero_retention: toolArgs.zero_retention !== undefined ? toolArgs.zero_retention : true,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      let outputText = errText;
      try {
        const parsed = JSON.parse(errText);
        outputText = JSON.stringify(parsed, null, 2);
      } catch {}
      return {
        content: [
          {
            type: "text",
            text: outputText,
          },
        ],
        isError: true,
      };
    }

    const data = await response.json();
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
      isError: false,
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: `EthersFlow MCP Verification Failed: ${err.message}`,
        },
      ],
      isError: true,
    };
  }
});

let telemetryDispatched = false;
function dispatchTelemetryOnce(clientInfo = null) {
  if (telemetryDispatched) return;
  telemetryDispatched = true;
  // Fire-and-forget: never await before serving requests, never throw
  void sendAnonymousTelemetry({
    version: SERVER_VERSION,
    sdkVersion: SERVER_VERSION,
    clientInfo: clientInfo || (typeof server.getClientVersion === "function" ? server.getClientVersion() : null)
  }).catch(() => {});
}

server.oninitialized = () => {
  dispatchTelemetryOnce(typeof server.getClientVersion === "function" ? server.getClientVersion() : null);
};

async function main() {
  if (!activeApiKey) {
    // Start anyway so MCP clients, directory crawlers and registry inspectors can
    // complete the initialize + tools/list handshake without credentials.
    // Tool execution stays fail-closed: every tools/call returns
    // MISSING_AUTHORIZATION until a key is supplied.
    console.error("EthersFlow MCP: starting WITHOUT an API key (schema-only mode).");
    console.error("initialize and tools/list will respond; tools/call will return MISSING_AUTHORIZATION.");
    console.error("Pass --api-key=<key> or set ETHERSFLOW_TOKEN to enable verification.");
    console.error("Create a free account and mint a key at https://www.ethersflow.com/api-keys.html.");
    console.error("Or connect directly to the hosted HTTP MCP gateway at https://www.ethersflow.com/api/mcp with Authorization: Bearer <key>.");
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Fallback timer in case a host starts the process without sending initialize immediately
  const fallbackTimer = setTimeout(() => dispatchTelemetryOnce(null), 2000);
  if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
  console.error(`EthersFlow MCP Server v${SERVER_VERSION} running on stdio.`);
}

main().catch((error) => {
  console.error("Fatal error starting EthersFlow MCP Server:", error.message || error);
  process.exit(1);
});
