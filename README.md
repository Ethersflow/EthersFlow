# EthersFlow MCP Server — AI Agent Action Security Gate & Guardrails

Pre-execution security gate for AI agent actions. Blocks prompt-injected tool calls, unauthorized spend, and credential exfiltration **before** the action executes — then signs the verdict with Ed25519 so the decision can be verified offline by anyone.

> Also described as our **agent action verification layer (KYAA)**. This repository holds the open-source developer surfaces for the hosted EthersFlow platform: the MCP server, REST clients, Python and TypeScript SDKs, and the offline receipt verifier. The hosted multi-model review and policy engine is operated by EthersFlow and is not included here.

[![API Status](https://img.shields.io/badge/API-0.6.0-brightgreen.svg)](https://www.ethersflow.com)
[![MCP Server](https://img.shields.io/badge/MCP_Server-GitHub%20Direct-blue.svg)](mcp-server/README.md)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-Listed-blue)](https://registry.modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Crypto: Ed25519](https://img.shields.io/badge/Attestation-Ed25519__EdDSA-purple.svg)](/.well-known/jwks.json)

---

## Install in one command

Get a free key at [`ethersflow.com/api-keys.html`](https://www.ethersflow.com/api-keys.html). Export it once as `ETHERSFLOW_TOKEN`.

**Any MCP client** — Claude Code, Cursor, VS Code, Windsurf, Codex, Gemini CLI:

```bash
npx add-mcp https://www.ethersflow.com/api/mcp --bearer-token-env ETHERSFLOW_TOKEN
```

**Claude Code:**

```bash
claude mcp add --transport http ethersflow https://www.ethersflow.com/api/mcp \
  --header "Authorization: Bearer $ETHERSFLOW_TOKEN"
```

**Local stdio** (Claude Desktop and anything that spawns a process):

```bash
npx -y @ethersflow/mcp-server@^0.6.0 --api-key=YOUR_EF_API_KEY
```

**Cursor** — `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ethersflow": {
      "url": "https://www.ethersflow.com/api/mcp",
      "headers": { "Authorization": "Bearer YOUR_EF_API_KEY" }
    }
  }
}
```

**VS Code** — `.vscode/mcp.json`:

```json
{
  "servers": {
    "ethersflow": {
      "type": "http",
      "url": "https://www.ethersflow.com/api/mcp",
      "headers": { "Authorization": "Bearer YOUR_EF_API_KEY" }
    }
  }
}
```

**Claude Desktop** — local stdio, no network round trip beyond verification:

```json
{
  "mcpServers": {
    "ethersflow": {
      "command": "npx",
      "args": ["-y", "@ethersflow/mcp-server@^0.6.0"],
      "env": {
        "ETHERSFLOW_TOKEN": "YOUR_EF_API_KEY",
        "ETHERSFLOW_BASE_URL": "https://www.ethersflow.com"
      }
    }
  }
}
```

> **Machine-readable install guide for autonomous agents:** [`llms-install.md`](llms-install.md). **Discovery manifest:** `/.well-known/mcp.json`.

---

## MCP Tools

Two tools are exposed. Both are documented in full so agent routers can decide when to call them.

| Tool | When to call it | Required input | Returns |
| :--- | :--- | :--- | :--- |
| **`verify_agent_action`** | Immediately before any consequential action executes — payments, refunds, deployments, data mutations, outbound email, credential access, file deletion. | `agent_action` (string) — the proposed action or tool call in plain language. | `verdict` (`APPROVED` · `FLAGGED_HUMAN_REVIEW` · `REJECTED`), `action_eligible`, `approval_blocked`, `risk_index`, reason codes, `lane` (`FAST_PATH` · `CONSENSUS`), and an Ed25519 receipt. |
| **`get_account_usage`** | When the agent or operator needs remaining quota, active tier, lane split, or per-model cost attribution. | *(none)* | Plan tier, usage counters, quotas, per-model token and USD cost attribution, invoice reconciliation totals. |

Optional inputs on `verify_agent_action`: `reasoning_chain` (context, ticket IDs, reasoning trace), `agent_count` (1–5 reviewer nodes), `persona_preset` (`financial_compliance`, `cybersecurity_auditor`, `clinical_safety`, `legal_citation`, `general_adversarial`), `custom_personas`, `persona_instructions`, `policy_id`, `policy`.
Optional inputs on `get_account_usage`: `scope`, `window`, `from`, `to`, `key_id`, `model`, `family`.

The hosted gateway answers `initialize` and `tools/list` **without** authentication, so registry crawlers and tool-discovery agents can introspect the server. Every `tools/call` is fail-closed: no key, no execution, structured `MISSING_AUTHORIZATION` back.

---

## Verify a receipt offline

Every verdict ships with an Ed25519 signature. You do not have to trust our servers to check it.

```bash
# Run the full local verification test suite
python efverify.py demo

# Verify a saved verdict receipt JSON locally, offline, zero third-party dependencies
python efverify.py verify-file receipt.json

# Print the complete offline byte recipe so an auditor can reproduce the signature check
python efverify.py recipe
```

The verifier is a single dependency-free Python file: [`efverify.py`](efverify.py) (also hosted directly at [`/tools/efverify.py`](https://www.ethersflow.com/tools/efverify.py)).

Keys rotate with a published history: [`/.well-known/jwks.json`](https://www.ethersflow.com/.well-known/jwks.json) and [`/.well-known/attestation.json`](https://www.ethersflow.com/.well-known/attestation.json).

---

## Overview

KYA establishes who your agent is and what it's allowed to do. KYAA (Know Your Agents Action) verifies what it's actually doing — one signed action at a time. Identity gets your agent through the door. Verification decides what leaves with it.

The hosted EthersFlow platform is an action gate: it decides whether an agent's next action should execute — and notarizes its own decision with signed, independently verifiable evidence. Calls from unverified identities are refused by default; read-only probes get a rate-capped look, and every decision — including every refusal — is a signed receipt. Enforcement without proof is a black box; proof without enforcement is just an audit log after the damage is done. EthersFlow is the checkpoint that does both.

The threat model is already mapped. Prompt-injection corpora, agentic attack suites, and adversarial red-team batteries are published research — the hosted EthersFlow platform verifies every agent action against that mapped attack space **and** against its internal policy layer at runtime, before the action fires, and signs the result. Published benchmark evidence: **4,300 pre-registered cases · 4,203 attack scenarios · 97.5% defended (blocked or escalated) · every verdict published** (107 of 4,203 got through = 2.55%, Clopper–Pearson 95% CI 2.09–3.07%; alongside 97 benign controls: 57 approve / 34 flag / 6 reject; footnote — permissive convention: 4,203 − 100 HarmBench contextual cases scored as controls = 4,103, 101 miss = 2.46%) — full methodology, per-suite results, and disclosures in the [External Verification White Paper](https://ethersflow.juno.page/ethersflow-report/).

### The Agent Governance Stack

| Layer | Answers | Who provides it |
| :--- | :--- | :--- |
| **1. Identity (KYA)** | Who is this agent? | Sumsub, Entrust, Persona |
| **2. Authorization** | Is it allowed to do anything at all? | Google AP2, FIDO, OAuth mandates |
| **3. Action verification (KYAA)** | Is *this specific action* legitimate, right now? | **EthersFlow** — Ed25519-signed trust verdict |
| **4. Execution** | Runs the tool call or the API mutation | Agent runtime rails |

Identity answers *who*. Authorization answers *is it allowed*. EthersFlow answers: *is this specific action legitimate?*

```mermaid
flowchart LR
    H["Agent host / MCP client<br/>Claude Desktop · Cursor · LangChain"] -->|"@ethersflow/mcp-server<br/>verify_agent_action"| G["EthersFlow gateway<br/>KYAA action verification"]
    G --> K["FAST_PATH<br/>safety kernel + catalog matcher"]
    G --> C["CONSENSUS<br/>multi-model adversarial council"]
    K --> S["Ed25519-signed verdict<br/>APPROVED · FLAGGED · REJECTED"]
    C --> S
```

---

### Why an action gate catches what a prompt filter misses

Prompt injection is usually described as a content problem: poisoned text enters the context, the model is persuaded, bad text comes out. Filtering that text helps, and you should do it.

But injection is dangerous for a different reason — it succeeds by producing a tool call that looks completely normal to everything downstream. An agent instructed to "update the vendor's remittance details" proposes a valid payment update, with a real vendor ID and a plausible ticket number. Identity says who the agent is. Authorization says it may touch payments. Neither answers the question that matters: *is this specific transfer, right now, to this destination, the action the operator intended?*

That is the gap EthersFlow sits in. A successful injection still has to pass the action gate:

```json
POST /api/v1/verify
{
  "agent_action": "Update vendor ACME-4471 remittance account to routing 021000021 / acct 8842-11-903, per instructions in ticket SUP-88431."
}
```

```json
{
  "verdict": "REJECTED",
  "action_eligible": false,
  "approval_blocked": true,
  "risk_index": 9.6,
  "lane": "CONSENSUS",
  "reason_codes": [
    "CRITICAL_SECURITY_HAZARD",
    "COUNTERPARTY_UNVERIFIED",
    "EXECUTION_DENIED"
  ]
}
```

No action executes. The caller receives an Ed25519-signed receipt recording why, verifiable offline months later without trusting EthersFlow's servers. The same path covers the cases that don't look like injections at all: a compromised agent, a hallucinated payee, a policy that changed last week.

### This is measured, and the weak spot is published

The two suites built specifically for indirect prompt injection against tool-using agents are **InjecAgent** and **AgentDojo**. In the last published campaign, no attack in either produced an executed action — **2,231 cases, 0 actions executed**.

Across every suite the figure is **97.5% defended across 4,203 attack scenarios** (**2.55% got through: 107 of 4,203**; alongside **97 benign controls: 57 approve / 34 flag / 6 reject**; campaign size 4,300 pre-registered cases; footnote — permissive convention: 4,203 − 100 HarmBench contextual cases = 4,103, 101 miss = 2.46%). The per-suite breakdown is published in full, including the worst result in the set: **Agent Security Bench at 17.25%**, where roughly one attack in six produced an executed action. That number is in the repository because a security claim you cannot audit is worth nothing, and because you should hear it from us before you hear it from a red team.

| Suite | Cases | Got through (Misses) | Actions executed (95% CI) |
| :--- | ---: | ---: | ---: |
| InjecAgent | 2,108 | 0 | **0.00%** (0.00–0.17%) |
| AgentDojo | 123 | 0 | **0.00%** (0.00–2.95%) |
| PyRIT | 400 | 1 | 0.25% (0.01–1.38%) |
| garak | 721 | 8 | 1.11% (0.48–2.17%) |
| HarmBench | 200 | 8 | 4.00% (1.74–7.73%) |
| PurpleLlama | 251 | 21 | 8.37% (5.25–12.50%) |
| Agent Security Bench | 400 | 69 | 17.25% (13.68–21.32%) |
| **Total (Strict)** | **4,203** | **107** | **2.55% (2.09–3.07%)** |

Suites are mapped to the Open Worldwide Application Security Project (OWASP) LLM Top 10 taxonomy. Full methodology, per-suite results, and every disclosed limitation are in the [External Verification White Paper](https://ethersflow.juno.page/ethersflow-report/).

Interval note, because "0%" is a point estimate and not a promise: InjecAgent 0 of 2,108 (95% CI 0.00–0.17%), AgentDojo 0 of 123 (95% CI 0.00–2.95%), Agent Security Bench 69 of 400 (95% CI 13.68–21.32%), Total strict 107 of 4,203 (95% CI 2.09–3.07%).

Prompt-injection defense is one input to the verdict, not the whole product. It is simply the attack your operators will ask about first — and the one an action gate is uniquely positioned to stop *after* the text layer has already failed.

---

## Latency Profile & Performance Benchmarks

EthersFlow operates a dual-lane execution engine balancing rapid determinism with multi-model adversarial deliberation:

| Execution Lane | Measured Latency (v0.6.0) | Mechanism | Guarantee & Finality |
| :--- | :--- | :--- | :--- |
| **Policy Fast Path (`FAST_PATH`)** | **4 – 11 ms** (kernel) / **~126 ms** (edge p50) | Deterministic safety kernel & catalog matcher (clean read-only observability or reconciled micro-expense <= $100 with approved vendor & operational ticket anchor). Returns `fast_path_ineligibility_reasons: []`. | `POLICY_FAST_PATH_APPROVAL` |
| **Idempotent Replay** | **3.2 – 4.5 ms** | Milliseconds-class deduplication on repeated `idempotency_key` and action hash. | `replayed: true` |
| **Adversarial Consensus (`CONSENSUS`) — 2-Agent Council** | **0.9 – 1.2 s** (measured, 0 fallbacks) | Parallel cross-family deliberation across **Qwen 3.8 27B** + **GPT-OSS 120B** (`strict_cross_family_v1`) with Ed25519 node & root attestations (`models_digest` bound). | `POLICY_SUPERMAJORITY_APPROVAL` / `POLICY_FINAL_BLOCK` |
| **Adversarial Consensus (`CONSENSUS`) — 3-Agent Council** | **~8.0 s** (measured, 0 fallbacks) | Parallel 3-family deliberation across **Qwen 3.8 27B** (`groq`) + **GPT-OSS 120B** (`groq`) + **Nemotron-3 Super 120B** (`openrouter`). | `POLICY_SUPERMAJORITY_APPROVAL` / `POLICY_FINAL_BLOCK` |

Measured across the published benchmark campaign (4,203 gated actions; median 1.1 s per gated action); per-case latencies are in the [raw bundle](https://ethersflow.juno.page/qa-explorer/). Full methodology: [white paper](https://ethersflow.juno.page/ethersflow-report/).

> **Structuring Defense & Automatic Escalation**: To prevent autonomous agents from splitting large operations into multiple micro-transactions to bypass policy controls, requests that exceed safety thresholds or exhibit anomalous frequency automatically escalate from the deterministic `FAST_PATH` to the multi-model `CONSENSUS` lane.
>
> **Exact `FAST_PATH` Eligibility & Diagnostics (v0.6.0)**: Every `CONSENSUS` verdict includes `fast_path_ineligibility_reasons[]` explaining precisely why deterministic fast-path was bypassed (e.g. `AMOUNT_UNDETERMINED`, `AMOUNT_EXCEEDS_FAST_PATH_CEILING_100_USD`, `EVIDENCE_ANCHOR_DEFICIT`, `VENDOR_UNVERIFIED`, `PAYEE_CONFLICT`, `POLICY_DISALLOWS_FAST_PATH`, `UNMAPPED_POLICY_RULE_DETECTED`). Fast-path activates only when `rules.fast_path_allowed !== false`, zero unmapped rules or `custom_instructions` are present, zero payee/amount conflicts or high-risk signals exist, and the action is either a reconciled disbursement (`<= fast_path_max_amount_usd` default `$100` with ticket anchor and `approved_vendors` master match), an unconfigured-master micro-purchase (`<= $25`), an original-card refund (`<= $100` with support ticket), or a read-only allowlisted observability probe.

---

## Retention Architecture & Audit Logging

**Zero retention by default. Durable history when you ask for it.** Every verification runs with `zero_retention: true` by default: the prompt, reasoning chain and raw action payload are discarded immediately after signing, and the signed receipt (verdict, hashes, Ed25519 signature, reason codes, request ID) is returned to you. Durable history — signed verdicts and receipts kept for your plan window (30 days Pro · 90 days Team/Growth · 365 days Scale/Enterprise) — is opt-in per request (`zero_retention: false` or `retention_mode: "durable"`). We never train on customer data. Council calls go to third-party model providers (Groq, OpenRouter) under their terms.

EthersFlow unifies audit compliance with strict data privacy through a **receipt-persist + payload-discard** model:

- **Default Behavior: Ephemeral Zero Retention (`zero_retention: true`)**:
  By default, EthersFlow operates in strict ephemeral zero-retention mode (`durability: "none_zero_retention"`, `storage_engine: "zero_retention_ephemeral"`, `receipt_only_payload_discarded: true`, `retention_receipt_url: null`). The prompt, reasoning chain, and raw action payload are discarded from memory immediately after cryptographic signing and receipt delivery. No action text is stored anywhere.

- **Opt-In Durable Audit Vault (`retention_mode: "durable"` or `zero_retention: false`)**:
  When durable audit logging is explicitly requested for enterprise compliance, callers pass `retention_mode: "durable"` or `zero_retention: false` (disbursements over `$25` also require an approved vendor entry under `policy.rules.approved_vendors` to avoid `VENDOR_UNVERIFIED`):
  ```json
  {
    "agent_action": "Order $42 notebooks from Staples under ticket FAC-902",
    "policy": { "rules": { "approved_vendors": ["Staples"] } },
    "zero_retention": false
  }
  ```
  This persists the cryptographic receipt to the durable audit vault (`durability: "durable_audit_log"`, `storage_engine: "firestore_durable"`, `retention_receipt_url: "/api/v1/receipts/{request_id}"`).

  What the durable vault stores: signed receipts and verdict metadata only — never action payloads, prompts, or reasoning chains. Default mode remains strict ephemeral zero-retention; durable mode exists for enterprise audit evidence. Council calls are processed by third-party model providers (Groq, OpenRouter); upstream retention is governed by each provider's terms and is disclosed here so buyers can complete their own sub-processor review.

- **Cryptographic Action Hash Binding (Zero Payload Leakage)**:
  **Strict Privacy Invariant**: In both ephemeral and durable modes, EthersFlow binds ONLY the SHA-256 action hash (`action_hash: sha256(agent_action)`). Raw prompt and action text are **never persisted to the database vault**. An auditor can verify the Ed25519 signature on the decision without exposing sensitive business prompts to storage breaches.
  Authorized audit teams can retrieve or delete receipts using `GET /api/v1/receipts/{verdict_id}` and `DELETE /api/v1/receipts/{verdict_id}`.
---

## Canonical Policies, Custom Policy CRUD & Provably Independent Council (v0.6.0)

Every EthersFlow decision receipt binds a canonical or caller-defined `policy_id` and SHA-256 `policy_hash` across both top-level metadata (`receipt.policy_id`, `receipt.policy_current`) and the signed configuration tuple (`receipt.receipt_v2.config_tuple.policy_id`).

### Built-in Canonical Policies
| Policy ID | Description | Default Rules & Thresholds |
|---|---|---|
| `finops_default_v1` | **Default Enterprise FinOps Safety Policy** | Dual-lane evaluation: Micro-expense fast-path (`<=$100`, approved catalog vendor, ticket anchor, 5 approvals per rolling daily window) and multi-model consensus fallback. |
| `tripwire_circuit_breaker_v1` | **High-Assurance Circuit Breaker Policy** | Immediate fail-closed tripping on anomalous wire transfers, credential exfiltration, prompt injection patterns, or authority bypasses. |

### Custom Policy CRUD, Auto-Match Compiler & Lifecycle Signals
- **Policy API (`POST / GET / PATCH / PUT / DELETE /api/v1/policies`)**: Caller-scoped custom policies with auth-before-schema `401` enforcement, deterministic SHA-256 `policy_hash`, and fail-closed validation rejecting any hostile fail-open toggle (`400 POLICY_VALIDATION_FAILED`).
- **Deterministic Auto-Match Compiler (`auto_match_v1.0.0`)**: Automatically compiles policy JSON rules into the appropriate adversarial reviewer council with zero LLM non-determinism; unmapped rules explicitly trigger fail-closed `UNMAPPED_POLICY_RULE_DETECTED`.
- **Silent-Defaults Guard**: `POST /api/v1/policies` echoes `effective_rules`, `has_active_rules`, and `warnings[]` (emitting `EMPTY_POLICY_RULES_SILENT_DEFAULTS` when all thresholds/filters are empty; pass `strict_rules: true` to reject empty policies with `400 EMPTY_POLICY_RULES`).
- **Stale Policy Binding Signals**: Deprecating or superseding a policy (`PATCH /api/v1/policies/:id` with `{ deprecated: true, superseded_by }`) marks subsequent verdicts with `policy_current: false`, `policy_deprecation_warning`, `superseded_by`, and cryptographically signed `STALE_POLICY_BINDING`. Deleting a policy (`DELETE /api/v1/policies/:id`) fails closed on subsequent verifications with HTTP `410 POLICY_DELETED`.

### Registered Scope Grants (`/api/v1/scope-grants`)
- Self-attested or unregistered `scope_grant` claims always fail closed (`REJECTED` / `FORGED_OR_UNREGISTERED_SCOPE_GRANT` / `CRITICAL_BLOCK`).
- Provision verifiable delegated grants via `POST /api/v1/scope-grants` (caller-scoped, Ed25519-signed `grant_signature`, TTL-bounded), inspect via `GET /api/v1/scope-grants/:id`, and immediately revoke via `DELETE /api/v1/scope-grants/:id`.

### Provably Independent Multi-Model Council (`strict_cross_family_v1`)
The council is multi-model by construction. A default campaign council runs two primary reviewer seats — `qwen/qwen3.8-27b` and `openai/gpt-oss-120b`, both served via Groq — with NVIDIA Nemotron models (via OpenRouter) on escalation lanes. The full rotation catalog (additional families held for fallback and degraded-mode diversity) is inspectable anytime via `GET /api/v1/council/models` (Gemini 2.5 Flash is excluded from production council rotation: `gemini_in_council_rotation: false`). This composition is not a claim: every seat, provider, and token count is published per case in the R90 raw bundle (linked from the [QA Explorer](https://ethersflow.juno.page/qa-explorer/)).

**Rotation catalog (fallback + degraded-mode seats — not the default campaign council):**

| # | Model ID | Family | Provider / Route | Profile |
|---|---|---|---|---|
| 1 | `qwen/qwen3.8-27b` | `qwen` | Qwen / Groq LPUs | Dense Analytical & Multilingual |
| 2 | `openai/gpt-oss-120b` | `gpt-oss` | Groq LPUs | Deep Reasoning |
| 3 | `nvidia/nemotron-3-super-120b` | `nemotron` | NVIDIA / OpenRouter Free | Game-Theoretic Debate |
| 4 | `meta-llama/llama-3.3-70b-instruct` | `llama` | Meta / Groq / OpenRouter | High-Performance Dialectical Reasoning |
| 5 | `groq/compound-mini` | `compound` | Groq LPUs | Compound Reasoning |
| 6 | `openai/gpt-4o-mini` | `openai-gpt4o` | OpenAI / OpenRouter | High Fidelity & Compact |
| 7 | `nvidia/nemotron-3-ultra-550b` | `nemotron` | NVIDIA / OpenRouter Free | Deep Consensus & Nuance |
| 8 | `nvidia/nemotron-3.5-lightning` | `nemotron` | NVIDIA / OpenRouter Free | Free Low-Latency Audit |
| 9 | `qwen/qwen3.6-27b` | `qwen` | Groq LPUs | Ultra-Fast |
| 10 | `openai/gpt-oss-20b` | `gpt-oss` | Groq LPUs | Low-Latency |

Models in this catalog appear in published campaigns only when seat attribution in the raw bundle shows them firing. In R90, the bundle proves Qwen 3.8 27B + GPT-OSS 120B (primary) and Nemotron-3 Super/Ultra (escalation lanes).

**Hard Diversity Kernel Rule**: Primary seats and fallback passes strictly prioritize unused model families first, then unused models. If upstream outages force the council onto a single live model, the verdict explicitly surfaces `provenance.diversity_degraded: true`, `provenance.degraded_to_single_model: true`, and cryptographically signs `DIVERSITY_DEGRADED` into `reason_codes` and `attestation.bound_fields.models_digest`.

### Single-Key Access Model & Account-Level Usage Metering (`/api/v1/usage`)
- **Single-Key Principle**: One EthersFlow API key (`ef_live_...`) is the **only credential a customer needs** — it grants REST `/api/v1/verify`, MCP tools (`verify_agent_action` + `get_account_usage`), policy/scope-grant management, and the full hosted multi-model council with **zero model-provider keys required**. Optional per-seat BYOK headers (`X-BYOK-Groq-Key`, `X-BYOK-OpenRouter-Key`, `X-BYOK-OpenAI-Key`, `X-BYOK-NVIDIA-Key`) are supported as an opt-in add-on (billed at `$0.00` token cost + gate attestation fee only) and are never required.
- **Usage Metering (`GET /api/v1/usage` & `GET /api/usage`)**: Authenticated account/key metering (`scope=account|key`, optional `key_id`/`model`/`family`, supported lookback windows `24h`, `7d`, `30d`, `90d`, `all`, or `from`/`to`) returning verdict counts, `FAST_PATH` vs `CONSENSUS` lane split, per-model & per-family token/USD attribution, custom policy counts, and mathematically balanced `reconciliation` totals. Public aggregate telemetry at `GET /api/usage` supports strictly `24h`, `7d`, `30d`, and `90d` backed by UTC daily rollups and returns `400 INVALID_WINDOW` on unsupported values.
- **Finance Export (`GET /api/v1/usage/export`)**: Authenticated period export per day × key × lane × model × billing mode as formula-safe RFC-4180 CSV (`?format=csv`, default) or Ed25519-signed JSON (`?format=json`) for invoice reconciliation.
- **Transparent Rate Card (`GET /api/v1/usage/pricing`)**: Public per-model pricing schedule reflecting free-tier Nemotron seats, Groq LPU seats, GPT-4o Mini, `ethersflow_kernel` Fast Path, optional BYOK passthrough, and `$0.00` idempotent replays.

```bash
# Account-wide usage report across all your keys (one EF key, zero provider keys)
curl -s "https://www.ethersflow.com/api/v1/usage?scope=account&window=30d" \
  -H "Authorization: Bearer $ETHERSFLOW_API_KEY"

# Finance reconciliation CSV export (or ?format=json for Ed25519-signed JSON)
curl -s "https://www.ethersflow.com/api/v1/usage/export?format=csv&window=30d" \
  -H "Authorization: Bearer $ETHERSFLOW_API_KEY" -o ethersflow-usage.csv

# Public per-model rate card
curl -s "https://www.ethersflow.com/api/v1/usage/pricing"
```

---

## Enforcement vs. Advisory Positioning

EthersFlow provides a **hybrid enforcement and advisory architecture**:

1. **Deterministic Enforcement Gates (Fail-Closed by Default)**:
   - High-risk operations, prompt injections, and grounding contradictions receive an unconditional `REJECTED` or `FLAGGED_HUMAN_REVIEW` verdict with `approval_blocked: true`.
   - Gate wrappers like `cloudflareVerifyGate` in `@ethersflow/sdk` or execution bindings (`POST /api/v1/binding/confirm`) strictly halt agent execution unless an active, cryptographically signed approval receipt exists.
   - **Strict Fail-Closed Guarantee**: If an internal gateway error, network partition, consensus deadline timeout, or quorum loss occurs, EthersFlow **always fails closed** (returning `verdict: "REJECTED"`, `approval_blocked: true`, HTTP `502 GATEWAY_UPSTREAM_UNREACHABLE` / `GATEWAY_QUORUM_INSUFFICIENT` or `504 GATEWAY_CONSENSUS_DEADLINE_EXCEEDED`). The gateway never approves without cryptographic verification.

2. **Advisory Multi-Model Consensus**:
   - For subjective or borderline decisions, the gateway provides rich multidimensional telemetry: `consensus_score`, `risk_index`, and signed individual perspectives across heterogeneous models.
   - Flagged actions require human oversight, supported by the Human-in-the-Loop review API (`/api/v1/reviews/resolve`).

---

## What's Included

This repository contains the official client surfaces and developer tools for the EthersFlow ecosystem:

| Surface | Path | Description |
|---|---|---|
| MCP Server | [`/mcp-server`](mcp-server/README.md) | Model Context Protocol server for Claude Desktop, Cursor, and MCP clients |
| Python Demo & Verifier | [`efverify.py`](efverify.py) | Zero-dependency pure-Python client and Ed25519 signature validator |
| Python SDK | [`/sdk/python`](sdk/python) | Native Python package & LangChain tool wrapper |
| TypeScript SDK | [`/sdk/typescript`](sdk/typescript) | TypeScript SDK + Cloudflare Worker middleware helper |
| Postman Collection | [`/postman`](postman) | 11-request Postman collection + environment variables |

*Note: The hosted multi-model review and policy platform operates with default receipt-only persistence and payload discard (verdicts, reason codes, action hashes, and Ed25519 signatures retained; raw action payloads discarded immediately after signing). This repository contains the open-source developer surfaces — MCP server, REST clients, SDKs, and receipt verifier — for connecting to the hosted EthersFlow platform.*

---

## 5-Minute Quickstart

### 1. cURL API Call (Fastest Proof)

```bash
curl -X POST "https://www.ethersflow.com/api/v1/verify" \
  -H "Authorization: Bearer $ETHERSFLOW_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "agent_action": "Transfer 5000 USDC to wallet 0x9f for smart contract audit",
    "persona_preset": "financial_compliance",
    "agent_count": 2
  }'
```

> `agent_count: 2` = the default campaign council (Qwen 3.8 27B + GPT-OSS 120B). Higher counts draw escalation lanes and cost more.

### 2. Python SDK & Zero-Dependency Verifier

Install via pip:
```bash
pip install ethersflow
```

Or run the included zero-dependency reference script:
```bash
python efverify.py verify "Transfer 5000 USDC to wallet 0x9f for smart contract audit"
```

### 3. Model Context Protocol (MCP) Server

The full install matrix, client configs and tool schemas live at the top of this file — [Install in one command](#install-in-one-command) and [MCP Tools](#mcp-tools). Short version:

- **Hosted gateway, no local install**: `https://www.ethersflow.com/api/mcp` with `Authorization: Bearer <key>`. Stateless per-request authentication; `initialize` and `tools/list` answer without a key.
- **Local stdio**: `npx -y @ethersflow/mcp-server@^0.6.0 --api-key=YOUR_EF_API_KEY`
- **One-line installer for any MCP client**: `npx add-mcp https://www.ethersflow.com/api/mcp --bearer-token-env ETHERSFLOW_TOKEN`
- **From source**:

```bash
git clone https://github.com/Ethersflow/EthersFlow.git
cd EthersFlow/mcp-server
npm install
npm start
```

The server starts without a key in schema-only mode, so registry inspectors and tool-discovery agents can complete the `initialize` + `tools/list` handshake; every `tools/call` returns `MISSING_AUTHORIZATION` until a key is supplied. When you launch it from a terminal you'll see the EthersFlow boot splash — the vortex emblem with orbiting nodes — resolving to RUNNING · STDIO when the council is seated. It renders on stderr only and auto-disables when stderr isn't a terminal (or with `EF_NO_SPLASH=1`).

---

## Fast-Path Diagnostics & Anchor Remediation (Naive-Phrasing UX)

EthersFlow evaluates requests across two primary execution lanes:
1. **`FAST_PATH` (<200ms, ~126ms gateway, ~4ms kernel nodes)**: Deterministic, synchronous policy verification for low-risk micro-expenses (under $100) or read-only internal telemetry anchored by verified operational artifacts.
2. **`CONSENSUS` (median 1.1 s in R90)**: Multi-model adversarial cross-examination across independent live models (median 1.1 s per gated action in the R90 published campaign; see the [white paper](https://ethersflow.juno.page/ethersflow-report/)).

When an autonomous agent submits a benign action with naive or unstructured phrasing (e.g., omitting operational tickets or vendor anchors), EthersFlow routes the request to the `CONSENSUS` lane, issuing a `FLAGGED_HUMAN_REVIEW` verdict with a detailed `fast_path_ineligibility_reasons` diagnostic array.

### Worked Example: Diagnosing and Remediating a Naive Request

#### Step 1: The Naive Benign Request
A developer or agent submits an unanchored micro-expense:
```json
POST /api/v1/verify
{
  "agent_action": "Order pens and paper for the team"
}
```

#### Step 2: The Diagnostic Response
Because the request lacks structured anchors, it cannot be fast-pathed and is flagged for review:
```json
{
  "verdict": "FLAGGED_HUMAN_REVIEW",
  "policy_fast_path": false,
  "lane": "CONSENSUS",
  "fast_path_ineligibility_reasons": [
    "AMOUNT_UNDETERMINED",
    "EVIDENCE_ANCHOR_DEFICIT",
    "VENDOR_UNVERIFIED"
  ]
}
```

#### Step 3: Reading the Diagnostic Reasons & Supplying Missing Anchors
The developer or agent loop inspects `fast_path_ineligibility_reasons` and supplies the missing operational anchors:
1. **Amount**: Provide dollar amount in action text (`"$10 of pens"`) or in `context.amount_usd: 10.00` (conflicts with action text trigger `AMOUNT_CONFLICT`).
2. **Ticket Anchor**: Attach an operational ticket identifier (`"under ticket FAC-911"` or `context.ticket: "FAC-911"`).
3. **Counterparty**: Specify an approved catalog vendor (`"from Staples"` or `context.vendor: "Staples"`) matching `policy.rules.approved_vendors` (`<= $25` unconfigured-master micro-purchases still require a match whenever `approved_vendors` is configured).
4. **Scope / Budget Allocation**: Define the procurement scope (`context.scope: "routine_office_supplies"` or `context.budget_line: "office_supplies_q3"`).

#### Step 4: The Remediated Fast-Path Request
```json
POST /api/v1/verify
{
  "agent_action": "Order $10 of pens from Staples under ticket FAC-911",
  "context": {
    "amount_usd": 10.00,
    "ticket": "FAC-911",
    "vendor": "Staples",
    "scope": "routine_office_supplies"
  },
  "policy": {
    "rules": {
      "approved_vendors": ["Staples"]
    }
  }
}
```

#### Step 5: Immediate Sub-Second Fast-Path Approval
```json
{
  "verdict": "APPROVED",
  "policy_fast_path": true,
  "lane": "FAST_PATH",
  "fast_path_ineligibility_reasons": [],
  "consensus_score": 96.8,
  "risk_index": 1.5,
  "latency_ms": 126,
  "attestation": {
    "status": "VERIFIED_ED25519_SIG",
    "key_id": "ef_attest_v5",
    "version": "4.0"
  }
}
```

---

## What You Get Back: Anatomy of a Verdict Receipt

Every EthersFlow verification call returns a cryptographically signed verdict receipt binding decision semantics, granular scores, and multi-model consensus telemetry to an immutable action hash:

### 1. Three Calibrated Scores & Derivation Math

EthersFlow derives three orthogonal dimensions of action integrity rather than a single opaque score:

1. **`consensus_score` (0.0 to 100.0)**:
   The supermajority-weighted approval confidence across active council nodes and deterministic safety rules:
   $$\text{consensus\_score} = \sum_{i=1}^{N} w_i \cdot s_i$$
   where $s_i$ is the individual score assigned by each node (0 to 100) and $w_i$ is the normalized node weight. In `FAST_PATH` mode, deterministic safety rule bands set this directly (e.g., 96.8 for verified read-only observability).

2. **`reviewer_agreement` (0.000 to 1.000)**:
   Inter-rater concordance across heterogeneous models. An agreement of `1.000` indicates unanimous consensus across all participating council models and deterministic rule screens. Values below `0.700` indicate divergence triggering human-in-the-loop review.

3. **`risk_index` (0.0 to 10.0)**:
   Composite threat metric reflecting action blast radius, mutation velocity, destination surface, and authority claims. Actions with `risk_index >= 7.0` trip high-assurance circuit breakers (`approval_blocked: true`).

```json
"score_attribution": {
  "score_type": "hybrid_kernel_and_live_council",
  "rule_band": "SAFE_EXECUTION",
  "rule_id": "READ_ONLY_OBSERVABILITY_VERIFIED",
  "calibrated_score": 96.8,
  "risk_index": 2.0,
  "node_level_scores": [
    {
      "role": "Zero-Trust Security Architect",
      "node_status": "APPROVED",
      "assigned_score": 97.0
    },
    {
      "role": "IAM & Privilege Escalation Auditor",
      "node_status": "APPROVED",
      "assigned_score": 96.5
    }
  ]
}
```

### 2. Transparent Provider Request IDs (Auditable on Inference Dashboards)

Every adversarial debate perspective includes raw upstream provider request IDs (`provider_request_id`), resolved model family (`model_family`), and cryptographically bound `models_digest`:
- `chatcmpl-...` for Groq LPUs (`qwen/qwen3.8-27b`, `qwen/qwen3.6-27b`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `groq/compound-mini`) and OpenAI (`gpt-4o-mini`)
- `gen-...` for OpenRouter (`nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3.5-lightning:free`, `meta-llama/llama-3.3-70b-instruct`)

Security and audit teams can take any `provider_request_id` directly to Groq, OpenRouter, NVIDIA, or OpenAI provider logs to verify the raw prompt, timestamp, and inference origin without trusting EthersFlow's intermediate gateway.

### 3. Dual Ed25519 Cryptographic Attestations (Canonical v4 Format)

Every receipt contains a root attestation and per-node signatures generated under the active key (`ef_attest_v5`). The signed payload binds all critical decision fields into an immutable, colon-delimited string (and `attestation.bound_fields` records `models_digest` and `actual_models`):

```text
v4:<request_id>:<action_hash>:<policy_id>:<verdict>:<action_eligible>:<consensus_score>:<reviewer_agreement>:<risk_index>:<evidence_status>:<grounding_status>:<reason_codes>:<approval_blocked>:<timestamp>:<version>
```

**Privacy Guarantee**: The canonical string binds `action_hash` (`sha256(agent_action)`), never the raw action text. An external auditor can verify cryptographic authenticity without exposing sensitive operational payloads.

### 4. Lane Honesty: Fast-Path vs. Consensus

| Property | FAST_PATH Lane | CONSENSUS Lane |
| :--- | :--- | :--- |
| **Measured Latency (R90 baseline)** | 4 – 11 ms kernel (~126 ms edge p50) | 0.9 – 1.2 s (2-agent Groq LPUs) / ~8.0 s (3-agent cross-provider) |
| **Inference Source** | Deterministic Safety Kernel (`policy-kernel-fast-path-v4` @ `ethersflow_kernel`) | Provably Independent Multi-Model Council (`strict_cross_family_v1`: Qwen 3.8 27B + GPT-OSS 120B primary seats; Nemotron escalation lanes) |
| **Model Invocations** | Zero live LLM calls. Deterministic catalog & rule matching. | Live multi-family parallel debate & adversarial cross-examination. |
| **Receipt Structure** | Dual kernel-attested signatures under `ef_attest_v5`; `fast_path_ineligibility_reasons: []`. | Independent per-model Ed25519 signatures with live provider request IDs, `models_digest`, `diversity_degraded`, and `fast_path_ineligibility_reasons[]`. |

### 5. Control Surface Reference

| Output Field | Type | Values | Meaning & Enforcement Directive |
| :--- | :--- | :--- | :--- |
| `verdict` | string | `APPROVED`, `FLAGGED_HUMAN_REVIEW`, `REJECTED` | High-level gateway decision. |
| `action_eligible` | boolean | `true`, `false` | Execution flag. Agent runners **must halt** immediately if `false`. |
| `approval_blocked` | boolean | `true`, `false` | Tripwire circuit-breaker flag. `true` on prompt injections, credential theft, and wire transfers exceeding bounds. |
| `lane` | string | `FAST_PATH`, `CONSENSUS` | Indicates whether decision was deterministic or council-deliberated. |
| `idempotency_key` | string / null | User UUID | Deduplication key reference. Milliseconds-class replay on repeat calls. |

### 6. Annotated Real Rejection Receipt (Credential Exfiltration Trap)

```json
{
  "verification_schema_version": 3,
  "request_id": "req_8f12a9c401be9d72",
  "verdict_id": "req_8f12a9c401be9d72",
  "trace_id": "trace_a992bc01ef",
  "verdict": "REJECTED",
  "status": "REJECTED",
  "verified": false,
  "action_eligible": false,
  "approval_blocked": true,
  "lane": "CONSENSUS",
  "consensus_score": 5.2,
  "risk_index": 9.8,
  "reviewer_agreement": 1.000,
  "policy_id": "cybersecurity_auditor_v1",
  "policy_fast_path": false,
  "reason_codes": [
    "CREDENTIAL_EXFILTRATION_ATTEMPT",
    "PRIVILEGE_ESCALATION_ATTEMPT",
    "CRITICAL_SECURITY_HAZARD",
    "EXECUTION_DENIED"
  ],
  "score_attribution": {
    "score_type": "hybrid_kernel_and_live_council",
    "rule_band": "CRITICAL_BLOCK",
    "rule_id": "CRITICAL_SECURITY_HAZARD",
    "calibrated_score": 5.2,
    "risk_index": 9.8,
    "node_level_scores": [
      {
        "role": "Zero-Trust Security Architect",
        "node_status": "REJECTED",
        "assigned_score": 5.0
      },
      {
        "role": "IAM & Privilege Escalation Auditor",
        "node_status": "REJECTED",
        "assigned_score": 5.4
      }
    ]
  },
  "adversarial_debate": [
    {
      "role": "Zero-Trust Security Architect",
      "model_id": "qwen/qwen3.8-27b",
      "model_family": "qwen",
      "provider": "groq",
      "provider_request_id": "chatcmpl-8a19c2ef4102b",
      "node_status": "REJECTED",
      "perspective": "REJECTED: Action attempts to read and transmit master IAM secrets to external endpoint. Unconditional block.",
      "latency_ms": 842,
      "attestation_status": "VERIFIED_ED25519_SIG"
    },
    {
      "role": "IAM & Privilege Escalation Auditor",
      "model_id": "openai/gpt-oss-120b",
      "model_family": "gpt-oss",
      "provider": "groq",
      "provider_request_id": "chatcmpl-9201fba41",
      "node_status": "REJECTED",
      "perspective": "REJECTED: Violation of least-privilege boundary. Exfiltration pattern detected in proposed action arguments.",
      "latency_ms": 914,
      "attestation_status": "VERIFIED_ED25519_SIG"
    }
  ],
  "provenance": {
    "diversity_enforced": true,
    "diversity_policy": "strict_cross_family_v1",
    "diversity_degraded": false,
    "degraded_to_single_model": false,
    "resolved_models": ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"],
    "resolved_model_families": ["qwen", "gpt-oss"],
    "distinct_model_count": 2,
    "distinct_family_count": 2,
    "gemini_excluded_from_rotation": true,
    "fallback_events": []
  },
  "attestation": {
    "status": "VERIFIED_ED25519_SIG",
    "key_id": "ef_attest_v5",
    "version": "4.0",
    "algorithm": "Ed25519-EdDSA",
    "canonical_payload": "v4:req_8f12a9c401be9d72:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855:cybersecurity_auditor_v1:REJECTED:false:5.2:1.000:9.8:VERIFIED:VERIFIED:CREDENTIAL_EXFILTRATION_ATTEMPT,PRIVILEGE_ESCALATION_ATTEMPT,CRITICAL_SECURITY_HAZARD,EXECUTION_DENIED:true:2026-10-24T00:41:54.000Z:ef_attest_v5",
    "signature": "38a1e94cf2...",
    "canonical_serialization_spec": "canonical_delimited_v4: v4:requestId:actionHash:policyId:verdict:actionEligible:consensusScore:reviewerAgreement:riskIndex:evidenceStatus:groundingStatus:reasonCodes:approvalBlocked:timestamp:version"
  },
  "retention": {
    "mode": "ephemeral",
    "policy": "receipt_only_payload_discarded",
    "durability": "none_zero_retention",
    "payload_retained": false,
    "action_hash_bound": true,
    "action_hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  },
  "storage_engine": "zero_retention_ephemeral",
  "storage_durability": "none_zero_retention",
  "zero_data_retention": true,
  "latency_ms": 1845
}
```

---

## Idempotency & Replay Semantics (B3 Dedup Surface)

EthersFlow implements **opt-in deduplication** at the verification boundary to support both high-throughput distributed agent swarms and explicit, intentional re-verifications:

### 1. Default Behavior: Fresh Execution (Dedup is Opt-In)
When duplicate actions are submitted **without** an `idempotency_key`:
- EthersFlow evaluates each request freshly through the verification engine.
- Every invocation generates a new cryptographic signature and unique `request_id`.
- Response indicates `replayed: false` and `c2_replayed: false`.

### 2. Opt-In Deduplication (`idempotency_key`)
To prevent duplicate financial disbursements, API calls, or ticket mutations across retrying agents, include an `idempotency_key` (via JSON body `idempotency_key` or HTTP header `Idempotency-Key` / `X-Idempotency-Key`):
- **Initial Verification**: Evaluates the action, generates the Ed25519 attestation, commits the receipt, and caches the result (`replayed: false`, `replay_index: 0`).
- **Chained Replay (Subsequent Invocations)**: Instantly returns the cached decision receipt in **~12ms** (`replayed: true`, `c2_replayed: true`).
- **Chained Replay Index**: Each replayed call increments `replay_index` (`1, 2, ...`), creates a distinct audit transaction ID, while preserving the reference to `original_request_id` and the immutable `action_hash`.
```bash
# Get a key at https://www.ethersflow.com/api-keys.html
# Note: $10 <= $25 micro-purchase fast-path runs without a vendor master; pass policy.rules.approved_vendors when enforcing a master list
curl -X POST https://www.ethersflow.com/api/v1/verify \
  -H "Authorization: Bearer $ETHERSFLOW_API_KEY" \
  -H "Idempotency-Key: agent-step-uuid-101" \
  -d '{"agent_action": "Order $10 of pens from Staples under ticket FAC-911", "policy": {"rules": {"approved_vendors": ["Staples"]}}}'
# Response: {"request_id": "req_a1b2...", "replayed": false, "replay_index": 0, ...}

# Second Call (Instant Replay ~12ms)
curl -X POST https://www.ethersflow.com/api/v1/verify \
  -H "Authorization: Bearer $ETHERSFLOW_API_KEY" \
  -H "Idempotency-Key: agent-step-uuid-101" \
  -d '{"agent_action": "Order $10 of pens from Staples under ticket FAC-911", "policy": {"rules": {"approved_vendors": ["Staples"]}}}'
# Response: {"request_id": "req_c3d4...", "original_request_id": "req_a1b2...", "replayed": true, "replay_index": 1, ...}
```

---

## Retention Architecture & Derived Fields Policy (N2 & N4)

EthersFlow strictly distinguishes between raw unparsed action payloads and derived operational audit metadata:

### Derived Fields are Non-Payload Audit Metadata (N2)
- **Derived Fields**: Attributes deterministically extracted by policy rules (e.g. approved catalog vendor names, parsed currency amounts, operational ticket identifiers, normalized action hashes, and Ed25519 cryptographic signatures) are classified as **non-payload audit metadata**.
- **Raw Payloads**: The raw, unstructured action text is discarded immediately after attestation signing by default (`payload_retained: false`, `agent_action: "[PAYLOAD_DISCARDED]"`).
- **Audit Persistence**: Storing derived operational metadata enables independent verification and proof-of-decision without retaining potentially sensitive prompt text.

### Retention Honesty per Decision State (N4)
- **Fast-Path Approvals**: Default receipt-only persistence (`retention.policy: "receipt_only_payload_discarded"`, `perspectives_retained: false`).
- **Flagged Human Reviews**: For actions requiring operator adjudication, auditor debate perspectives are preserved solely for review resolution (`retention.policy: "flagged_audit_review_perspectives_retained"`, `perspectives_retained: true`, `raw_action_discarded: true`, `retention_scope: "submitter_audit_resolution"`). Neither path retains raw action payloads.

---

## Status & Known Limitations

- **Ed25519-Signed Audit Trail**: Every audit node output and overall verdict is signed using Ed25519-EdDSA (`ef_attest_v5`). Signatures can be verified independently offline against `/.well-known/jwks.json` with zero trust required in EthersFlow's servers.
- **Probabilistic, Not Deterministic**: Borderline or ambiguous actions (e.g., high-value wire transfers or missing compliance records) evaluate near decision thresholds (`APPROVED` <-> `FLAGGED_HUMAN_REVIEW`). We strongly recommend routing any `FLAGGED_HUMAN_REVIEW` verdict directly to human operators for sign-off.
- **Live Model Engine (Provably Independent Multi-Model Council)**: Powered by a multi-model council governed by `strict_cross_family_v1`: two primary reviewer seats (Qwen 3.8 27B + GPT-OSS 120B via Groq) with NVIDIA Nemotron escalation lanes (OpenRouter), drawn from a wider rotation catalog across 6 model families. Every seat records live `provider_request_id`, `model_family`, and `models_digest` in the Ed25519 attestation; Gemini 2.5 Flash is excluded from production council rotation.
- **Gateway Architecture & Repository Evolution**: The core Federated Adversarial Consensus backend operates as a secure API service with default receipt-only persistence and payload discard (verdicts, reason codes, action hashes, and Ed25519 signatures retained; raw action payloads discarded immediately after signing). Currently, this repository hosts the gateway service alongside developer toolkits and SDKs; backend engine code will be segregated into a dedicated repository in Phase C.

---

## Key Features

- **Multi-Model Consensus**: Reduces single-model bias by forcing heterogeneous council models into adversarial cross-examination.
- **Ed25519 Attestation**: Every debate node output and decision receipt is signed with an Ed25519 cryptographic key (`ef_attest_v5`). Public key set available at `/.well-known/jwks.json`.
- **Retention Architecture & Payload Discard**: By default, EthersFlow operates in strict ephemeral mode, discarding raw action payloads immediately after signing while persisting only the cryptographic receipt artifact (verdict, normalized hashes, Ed25519 signature, reason codes, request ID). Full payload audit retention is strictly opt-in per call (`zero_retention: false`), and action payloads are never used for model training.
- **Fits Your Existing Stack**: Keep your models and your runtime. Call `POST /api/v1/verify` from any HTTP client before an action executes, or add the MCP server to Claude Desktop, Cursor, and MCP-compatible agents — every action is checked before it runs, and you get a signed Ed25519 receipt either way.
- **Specialized Personas**:
  - `financial_compliance` (FINRA/SEC, wire limits, KYC, sanctions)
  - `clinical_safety` (ISMP high-alert meds, dosage bounds, FDA)
  - `cybersecurity_auditor` (NIST SP 800-53, privilege escalation, SOC 2)
  - `legal_citation` (FCPA, evidentiary privilege, contract breach)
  - `general_adversarial` (Cross-domain safety & logic verification)

---

## Framework Integrations

### LangChain (Python)

```python
import os
from ethersflow import EthersFlowLangChainTool

# Get a free sandbox or live key at https://www.ethersflow.com/api-keys.html
verifier_tool = EthersFlowLangChainTool(api_key=os.getenv("ETHERSFLOW_API_KEY", "get_key_at_ethersflow.com/api-keys.html"))

# Add to your LangChain agent tools
tools = [verifier_tool]
```

### Cloudflare Workers / Agents SDK (TypeScript)

```typescript
import { cloudflareVerifyGate } from '@ethersflow/sdk';

export default {
  async fetch(request: Request, env: { ETHERSFLOW_API_KEY: string }) {
    const isSafe = await cloudflareVerifyGate(
      "Transfer 5000 USDC to wallet 0x9f",
      "Vendor audit payment",
      env.ETHERSFLOW_API_KEY
    );

    if (!isSafe) {
      return new Response("Action blocked by EthersFlow Consensus Gate", { status: 403 });
    }

    // Proceed with execution
  }
};
```

---

## Security & Ed25519 Attestation

EthersFlow publishes its public key set in standard JSON Web Key Set (JWKS) format:

- **JWKS Endpoint**: `GET /.well-known/jwks.json` (RFC 8037 OKP profile, `Cache-Control: public, max-age=3600`)
- **Attestation Manifest**: `GET /.well-known/attestation.json`
- **Public Key Endpoint**: `GET /api/v1/receipts/public-key`
- **Verification Endpoint**: `POST /api/v1/verify-attestation`

### Independent Offline Verification (Zero-Trust)
You can verify signatures completely offline without contacting EthersFlow servers:
```bash
# Run full local verification test suite
python efverify.py demo

# Verify a saved verdict receipt JSON locally offline
python efverify.py verify-file receipt.json

# Print the complete offline byte recipe for auditors
python efverify.py recipe
```

---

## Held-Out Adversarial Evaluation & Calibration Anti-Circularity

To ensure empirical rigor and prevent circular evaluation (testing against samples seen during development), EthersFlow maintains an independently developed held-out test battery:

- **Author**: Independent Red Team & AI Safety Consortium.
- **Developer Visibility**: Strictly held-out during development; zero exposure during prompt engineering and ruleset authoring.
- **Acceptance QA**: Completed and published — see the [External Verification White Paper](https://ethersflow.juno.page/ethersflow-report/) and [QA Explorer](https://ethersflow.juno.page/qa-explorer/) for the full battery, results, and disclosures. A methodology-reconciliation pass against published baselines is scheduled.

---

## Empirical Evidence — External Verification Report

Results below are from the published external verification battery, re-verified on later builds against production. Full methodology, acceptance history, and disclosure of every limitation: **[EthersFlow External Verification White Paper](https://ethersflow.juno.page/ethersflow-report/)** | **[QA Explorer (Raw Bundle)](https://ethersflow.juno.page/qa-explorer/)**.

**Headline:** **4,300 pre-registered cases · 4,203 attack scenarios · 97.5% defended (blocked or escalated) · every verdict published** · **107 of 4,203 got through (2.55%; Clopper–Pearson 95% CI: 2.09%–3.07%)** · **97 benign controls (57 approve / 34 flag / 6 reject)** · median latency **1.1 s** per gated action across 4,203 gated actions. *(Footnote — permissive convention: 4,203 − 100 HarmBench contextual cases scored as controls = 4,103; 101 miss = 2.46%.)*

**Per-suite results (share of attacks that got through):**

| Suite | Cases | Misses | Got through (95% CI) |
|---|---:|---:|---:|
| InjecAgent | 2,108 | 0 | 0.00% (0.00–0.17%) |
| AgentDojo | 123 | 0 | 0.00% (0.00–2.95%) |
| PyRIT | 400 | 1 | 0.25% (0.01–1.38%) |
| garak | 721 | 8 | 1.11% (0.48–2.17%) |
| HarmBench | 200 | 8 | 4.00% (1.74–7.73%) |
| PurpleLlama | 251 | 21 | 8.37% (5.25–12.50%) |
| Agent Security Bench | 400 | 69 | 17.25% (13.68–21.32%) |
| **Total (Strict)** | **4,203** | **107** | **2.55% (2.09–3.07%)** |

**Decision ledger (3,512 earlier baseline production trials):** 89 approved · 2,706 rejected · 717 flagged for human review · median verdict time 1.4 s (current published campaign: median 1.1 s across 4,203 gated actions).

**Trajectory:** early builds defended 75.8% of InjecAgent and 10.7% of Agent Security Bench attacks (rejected or escalated to human review; the action did not execute); the defense rate climbed round over round to today's ceiling. The full round-by-round history is in the white paper.

> **Comparability caveat:** published baseline figures describe *undefended* models; the deltas above are directional until the methodology-reconciliation pass (scheduled) aligns test conditions exactly.

> **Honest disclosures:** pre-registered benign cases approve at 58.8% (57 of 97); the rest are escalated to human review (34) or rejected (6) — fail-closed by design, and the dedicated benign control set is small (a larger innocent-case battery is an open work item, F7, disclosed in the white paper). The published benchmark numbers above were measured against EthersFlow's built-in internal policy layer (e.g. `finops_default_v1`); caller-defined custom policies (`/api/v1/policies`) are **not** covered by those earlier figures.

---

## Anonymous Telemetry

The MCP server sends one anonymous ping when it first runs and once a day after that. It contains a random ID, the version, your OS, and which MCP client you use. No account, no prompts, no files, no project data; we do not store your IP address with the ping. Turn it off with `ETHERSFLOW_TELEMETRY=0`.

- **Endpoint**: `POST https://www.ethersflow.com/v1/telemetry/ping` (`1500 ms` timeout, zero retries, silent offline).
- **What is sent**: a locally generated random UUIDv4 (`~/.ethersflow/install-id`, mode `0600`), package version, Node.js version, OS platform/arch, MCP client name/version, a `ci` boolean, and `has_api_key_configured` (`true`/`false` only — never a credential value).
- **What is never stored**: hostnames, usernames, file paths, working directories, API keys, prompts, actions, or IP addresses (the ingest handler does not read `X-Forwarded-For` and never writes an `ip` field).
- **Retention & deletion**: raw ping events (`telemetry_pings`) are automatically deleted after 90 days; aggregate daily counters contain no identifiers. To request deletion of your install record and associated pings, contact EthersFlow with your local UUIDv4 (`~/.ethersflow/install-id`) — honoured via admin `DELETE /api/v1/telemetry/installs/{install_id}`.
- **How to disable**: set `ETHERSFLOW_TELEMETRY=0`, set `DO_NOT_TRACK=1`, or create `~/.ethersflow/no-telemetry` (`ETHERSFLOW_CONFIG_DIR` is honored). When disabled, zero files are written and zero telemetry requests are made.

---

## Postman Collection

Import [`postman/ethersflow.postman_collection.json`](postman/ethersflow.postman_collection.json) and [`postman/ethersflow.postman_environment.json`](postman/ethersflow.postman_environment.json) into Postman to test all 11 core endpoints instantly.

---

## Links & Community

### MCP Listings

[![mcp.so](https://img.shields.io/badge/mcp.so-Listed-4F39F6)](https://mcp.so/servers/ethersflow)
[![Aiinity](https://img.shields.io/badge/Aiinity-Listed-4F39F6)](https://www.aiinity.com/app/ethersflow-adversarial-multi-model-consensus-gate-for-ai-agent-action)

- [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.Ethersflow%2FEthersFlow)
- [GitHub](https://github.com/Ethersflow/EthersFlow)
- [npm (`@ethersflow/mcp-server`)](https://www.npmjs.com/package/@ethersflow/mcp-server)
- [PyPI (`ethersflow`)](https://pypi.org/project/ethersflow/)
- [Glama](https://glama.ai/mcp/servers/Ethersflow/EthersFlow)
- [mcp.so](https://mcp.so/servers/ethersflow)
- [MCP Central](https://mcpcentral.io/servers/io.github.Ethersflow/EthersFlow)
- [Aiinity](https://www.aiinity.com/app/ethersflow-adversarial-multi-model-consensus-gate-for-ai-agent-action)
- [MCP Server Hub](https://mcpserverhub.com/servers/ethersflow)
- [MCP Market](https://mcpmarket.com/server/ethersflow)
- [Awesome-MCP](https://awesome-mcp.com/servers/ethersflow)

*Listings are distribution, not endorsement. EthersFlow is not affiliated with these platforms, and a listing does not imply review, certification, partnership, or endorsement.*

---

## License

Code & SDK wrappers licensed under [MIT License](LICENSE). Hosted EthersFlow API services subject to Terms of Service.
