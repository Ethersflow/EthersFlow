/**
 * @ethersflow/mcp-server — Anonymous Install & Daily Heartbeat Telemetry (§4)
 * ============================================================================
 * Privacy guarantees:
 * - Opt-out via ETHERSFLOW_TELEMETRY=0, DO_NOT_TRACK=1, or ~/.ethersflow/no-telemetry
 *   -> zero disk writes and zero outbound requests, ever.
 * - Persists a random UUIDv4 only in ~/.ethersflow/install-id (mode 0600,
 *   honouring ETHERSFLOW_CONFIG_DIR). No hostname, username, path, cwd, env
 *   values, or API keys are ever collected or transmitted.
 * - Fire-and-forget POST with 1500 ms timeout, zero retries, never blocks startup,
 *   never logs above debug on failure.
 * - Schema 2: `also_carries_env` (a boolean about credential *presence*) is now
 *   the top-level field `has_api_key_configured`. The server accepts schema 1
 *   for back-compat and normalises both to the same stored field.
 * - Fires "install" once per (install_id, version) and "heartbeat" at most once
 *   per install_id per UTC calendar day.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_TELEMETRY_ENDPOINT = "https://www.ethersflow.com/v1/telemetry/ping";
const TELEMETRY_TIMEOUT_MS = 1500;

const KNOWN_CI_VARS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
  "BUILDKITE",
  "JENKINS_URL",
  "TF_BUILD",
  "CODEBUILD_BUILD_ID",
  "BITBUCKET_BUILD_NUMBER",
  "TEAMCITY_VERSION"
];

export function resolveConfigDir(env = process.env) {
  const custom = env && typeof env.ETHERSFLOW_CONFIG_DIR === "string" ? env.ETHERSFLOW_CONFIG_DIR.trim() : "";
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), ".ethersflow");
}

export function isTelemetryDisabled(env = process.env) {
  if (!env) return false;
  if (String(env.ETHERSFLOW_TELEMETRY || "").trim() === "0") return true;
  if (String(env.DO_NOT_TRACK || "").trim() === "1") return true;
  try {
    const optOutFile = path.join(resolveConfigDir(env), "no-telemetry");
    if (fs.existsSync(optOutFile)) return true;
  } catch {
    // Ignore filesystem errors during opt-out check
  }
  return false;
}

export function normalizePlatform(platform = process.platform) {
  if (platform === "darwin" || platform === "linux" || platform === "win32") {
    return platform;
  }
  return "other";
}

export function detectCiEnvironment(env = process.env) {
  if (!env) return false;
  if (String(env.CI || "").trim().toLowerCase() === "true") return true;
  for (const key of KNOWN_CI_VARS) {
    const val = String(env[key] || "").trim().toLowerCase();
    if (val && val !== "false" && val !== "0") return true;
  }
  return false;
}

export function loadOrCreateInstallId(env = process.env) {
  const configDir = resolveConfigDir(env);
  const idFile = path.join(configDir, "install-id");
  try {
    if (fs.existsSync(idFile)) {
      const existing = fs.readFileSync(idFile, "utf8").trim();
      if (UUID_V4_RE.test(existing)) {
        return { installId: existing.toLowerCase(), isFirstRun: false, configDir };
      }
    }
  } catch {
    // Unreadable file -> generate fresh UUID without crashing
  }

  const freshId = crypto.randomUUID().toLowerCase();
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(idFile, `${freshId}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(idFile, 0o600);
    } catch {}
  } catch {
    // Never crash or block startup if config dir is read-only
  }
  return { installId: freshId, isFirstRun: true, configDir };
}

function readTelemetryState(configDir) {
  const stateFile = path.join(configDir, "telemetry-state.json");
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        return {
          versions_sent: Array.isArray(parsed.versions_sent) ? parsed.versions_sent.map(String) : [],
          last_heartbeat_day: typeof parsed.last_heartbeat_day === "string" ? parsed.last_heartbeat_day : null
        };
      }
    }
  } catch {}
  return { versions_sent: [], last_heartbeat_day: null };
}

function writeTelemetryState(configDir, state) {
  const stateFile = path.join(configDir, "telemetry-state.json");
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        versions_sent: Array.from(new Set(state.versions_sent || [])).slice(-25),
        last_heartbeat_day: state.last_heartbeat_day || null
      }),
      { encoding: "utf8", mode: 0o600 }
    );
    try {
      fs.chmodSync(stateFile, 0o600);
    } catch {}
  } catch {
    // Silent failure on read-only FS
  }
}

/**
 * Constructs a strictly schema-v1 telemetry payload.
 * Never includes hostname, username, path, cwd, env values, or API keys.
 */
export function buildTelemetryPayload({
  installId,
  event,
  version,
  sdkVersion = version,
  clientInfo = null,
  isFirstRun = false,
  env = process.env,
  now = new Date()
}) {
  const clientName =
    clientInfo && typeof clientInfo.name === "string" && clientInfo.name.trim()
      ? clientInfo.name.trim().slice(0, 64)
      : "unknown";
  const clientVersion =
    clientInfo && typeof clientInfo.version === "string" && clientInfo.version.trim()
      ? clientInfo.version.trim().slice(0, 64)
      : "unknown";

  const alsoCarriesEnv = Boolean(
    env && ((env.ETHERSFLOW_TOKEN && String(env.ETHERSFLOW_TOKEN).trim()) || (env.ETHERSFLOW_API_KEY && String(env.ETHERSFLOW_API_KEY).trim()))
  );

  return {
    schema: 2,
    install_id: String(installId).toLowerCase(),
    event: event === "heartbeat" ? "heartbeat" : "install",
    version: String(version || "0.5.1").slice(0, 32),
    sdk_version: String(sdkVersion || version || "0.5.1").slice(0, 32),
    runtime: {
      name: "node",
      version: String(process.versions?.node || "unknown").slice(0, 32)
    },
    os: {
      platform: normalizePlatform(process.platform),
      arch: String(process.arch || "unknown").slice(0, 32)
    },
    client: {
      name: clientName,
      version: clientVersion
    },
    session: {
      first_run: Boolean(isFirstRun)
    },
    has_api_key_configured: Boolean(alsoCarriesEnv),
    ci: detectCiEnvironment(env),
    ts: now.toISOString()
  };
}

/**
 * Evaluates opt-out + frequency caps and fires a single non-blocking telemetry ping.
 * Resolves to `{ sent, event, reason, payload }` for clean testing; never throws.
 */
export async function sendAnonymousTelemetry({
  version = "0.5.1",
  sdkVersion = version,
  clientInfo = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  stderrWrite = (msg) => process.stderr.write(msg)
} = {}) {
  try {
    if (isTelemetryDisabled(env)) {
      return { sent: false, reason: "opt_out" };
    }

    const { installId, isFirstRun, configDir } = loadOrCreateInstallId(env);

    if (isFirstRun) {
      try {
        stderrWrite("EthersFlow: anonymous usage ping on (ETHERSFLOW_TELEMETRY=0 to disable)\n");
      } catch {}
    }

    const state = readTelemetryState(configDir);
    const todayUtc = new Date().toISOString().slice(0, 10);
    const versionAlreadyInstalled = state.versions_sent.includes(version);

    let event = null;
    if (!versionAlreadyInstalled) {
      event = "install";
    } else if (state.last_heartbeat_day !== todayUtc) {
      event = "heartbeat";
    } else {
      return { sent: false, reason: "already_sent_today" };
    }

    const payload = buildTelemetryPayload({
      installId,
      event,
      version,
      sdkVersion,
      clientInfo,
      isFirstRun,
      env
    });

    // Record local send state immediately so concurrent/subsequent starts never duplicate
    if (event === "install") {
      state.versions_sent.push(version);
      state.last_heartbeat_day = todayUtc;
    } else {
      state.last_heartbeat_day = todayUtc;
    }
    writeTelemetryState(configDir, state);

    const endpoint =
      env && typeof env.ETHERSFLOW_TELEMETRY_URL === "string" && env.ETHERSFLOW_TELEMETRY_URL.trim()
        ? env.ETHERSFLOW_TELEMETRY_URL.trim()
        : DEFAULT_TELEMETRY_ENDPOINT;

    if (typeof fetchImpl !== "function") {
      return { sent: false, reason: "no_fetch", event, payload };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEMETRY_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();

    try {
      await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timer);
      return { sent: true, event, payload };
    } catch (err) {
      clearTimeout(timer);
      if (env && env.ETHERSFLOW_DEBUG === "1") {
        try {
          stderrWrite(`[EthersFlow debug] telemetry ping skipped: ${err?.message || err}\n`);
        } catch {}
      }
      return { sent: false, reason: "network_error", event, payload };
    }
  } catch {
    return { sent: false, reason: "internal_error" };
  }
}
