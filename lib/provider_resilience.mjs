// ============================================================================
// Provider Circuit Breaker & Rolling Latency Telemetry (Production SLA Guard)
// ============================================================================

const CIRCUIT_FAILURE_THRESHOLD = Math.max(
  2,
  Number(process.env.ETHERSFLOW_CIRCUIT_FAILURE_THRESHOLD) || 3
);
const CIRCUIT_COOLDOWN_MS = Math.max(
  10000,
  Number(process.env.ETHERSFLOW_CIRCUIT_COOLDOWN_MS) || 60000
);
const MAX_SAMPLES = 200;

export const PRIMARY_SEAT_TIMEOUT_MS = Math.max(
  3000,
  Number(process.env.ETHERSFLOW_PRIMARY_TIMEOUT_MS) || 9000
);
export const FALLBACK_SEAT_TIMEOUT_MS = Math.max(
  3000,
  Number(process.env.ETHERSFLOW_FALLBACK_TIMEOUT_MS) || 7500
);
export const CONSENSUS_DEADLINE_MS = Math.max(
  10000,
  Number(process.env.ETHERSFLOW_CONSENSUS_DEADLINE_MS) || 22000
);

const providerStats = new Map();
const laneStats = {
  FAST_PATH: { total: 0, errors: 0, fallbackUsed: 0, samples: [] },
  CONSENSUS: { total: 0, errors: 0, fallbackUsed: 0, samples: [] }
};

function getOrInitProvider(provider) {
  const key = String(provider || 'unknown').toLowerCase();
  let rec = providerStats.get(key);
  if (!rec) {
    rec = {
      provider: key,
      state: 'closed', // 'closed' | 'open' | 'half_open'
      consecutiveFailures: 0,
      openUntilMs: 0,
      circuitTrips: 0,
      totalCalls: 0,
      successCalls: 0,
      errorCalls: 0,
      timeoutCalls: 0,
      rateLimitCalls: 0,
      samples: [],
      lastError: null,
      lastFailureAt: null,
      lastSuccessAt: null
    };
    providerStats.set(key, rec);
  }
  return rec;
}

function pushSample(arr, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return;
  arr.push(Math.round(n));
  if (arr.length > MAX_SAMPLES) arr.shift();
}

function percentile(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function isCircuitTrippableFailure({ error, statusCode }) {
  const code = Number(statusCode || 0);
  const msg = String(error || '').toLowerCase();
  // Do not trip circuit on invalid/missing key config; DO trip on timeouts, 429, 5xx, network errors
  if (msg.includes('missing ') && msg.includes('api key')) return false;
  if (code === 401 || code === 403) return false;
  if (code === 429 || code >= 500) return true;
  if (
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('socket hang up') ||
    msg.includes('network') ||
    msg.includes('empty model content')
  ) {
    return true;
  }
  return false;
}

export function shouldSkipProvider(provider, nowMs = Date.now()) {
  const rec = getOrInitProvider(provider);
  if (rec.state === 'open') {
    if (nowMs < rec.openUntilMs) {
      return {
        skip: true,
        state: 'open',
        retryAfterMs: Math.max(0, rec.openUntilMs - nowMs),
        lastError: rec.lastError
      };
    }
    // Cooldown expired -> allow half-open probe
    rec.state = 'half_open';
  }
  return { skip: false, state: rec.state, retryAfterMs: 0, lastError: rec.lastError };
}

export function recordProviderOutcome({
  provider,
  ok,
  latencyMs = 0,
  error = null,
  statusCode = null,
  nowMs = Date.now()
}) {
  const rec = getOrInitProvider(provider);
  rec.totalCalls += 1;
  pushSample(rec.samples, latencyMs);

  if (ok) {
    rec.successCalls += 1;
    rec.consecutiveFailures = 0;
    rec.state = 'closed';
    rec.openUntilMs = 0;
    rec.lastSuccessAt = new Date(nowMs).toISOString();
    return rec;
  }

  rec.errorCalls += 1;
  rec.lastError = String(error || `HTTP ${statusCode || 'ERR'}`).slice(0, 140);
  rec.lastFailureAt = new Date(nowMs).toISOString();
  if (String(error || '').toLowerCase().includes('timeout')) {
    rec.timeoutCalls += 1;
  }
  if (Number(statusCode) === 429) {
    rec.rateLimitCalls += 1;
  }

  if (isCircuitTrippableFailure({ error, statusCode })) {
    rec.consecutiveFailures += 1;
    if (rec.state === 'half_open' || rec.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      rec.state = 'open';
      rec.openUntilMs = nowMs + CIRCUIT_COOLDOWN_MS;
      rec.circuitTrips += 1;
    }
  }
  return rec;
}

export function recordGateLatency({ lane = 'CONSENSUS', latencyMs = 0, ok = true, fallbackUsed = false }) {
  const bucket = lane === 'FAST_PATH' ? laneStats.FAST_PATH : laneStats.CONSENSUS;
  bucket.total += 1;
  if (!ok) bucket.errors += 1;
  if (fallbackUsed) bucket.fallbackUsed += 1;
  pushSample(bucket.samples, latencyMs);
}

export function getProviderHealthSnapshot(configuredProviders = ['groq', 'openrouter'], nowMs = Date.now()) {
  const providers = {};
  const names = Array.from(new Set([...configuredProviders, ...providerStats.keys()]));
  let degradedProviders = 0;

  for (const name of names) {
    const rec = getOrInitProvider(name);
    let effectiveState = rec.state;
    let cooldownRemainingMs = 0;
    if (rec.state === 'open') {
      if (nowMs < rec.openUntilMs) {
        cooldownRemainingMs = Math.max(0, rec.openUntilMs - nowMs);
        degradedProviders += 1;
      } else {
        effectiveState = 'half_open';
      }
    }
    const successRatePct = rec.totalCalls > 0
      ? Number(((rec.successCalls / rec.totalCalls) * 100).toFixed(1))
      : null;
    providers[name] = {
      circuit_state: effectiveState,
      cooldown_remaining_ms: cooldownRemainingMs,
      consecutive_failures: rec.consecutiveFailures,
      circuit_trips: rec.circuitTrips,
      total_calls: rec.totalCalls,
      error_calls: rec.errorCalls,
      timeout_calls: rec.timeoutCalls,
      rate_limit_calls: rec.rateLimitCalls,
      success_rate_pct: successRatePct,
      p50_ms: percentile(rec.samples, 50),
      p95_ms: percentile(rec.samples, 95),
      max_ms: rec.samples.length ? Math.max(...rec.samples) : null,
      last_error: rec.lastError,
      last_success_at: rec.lastSuccessAt,
      last_failure_at: rec.lastFailureAt
    };
  }

  const formatLane = (b) => ({
    requests_observed: b.total,
    errors: b.errors,
    fallback_rate_pct: b.total > 0 ? Number(((b.fallbackUsed / b.total) * 100).toFixed(1)) : 0,
    p50_ms: percentile(b.samples, 50),
    p95_ms: percentile(b.samples, 95),
    max_ms: b.samples.length ? Math.max(...b.samples) : null
  });

  return {
    circuit_policy: {
      failure_threshold: CIRCUIT_FAILURE_THRESHOLD,
      cooldown_ms: CIRCUIT_COOLDOWN_MS,
      primary_timeout_ms: PRIMARY_SEAT_TIMEOUT_MS,
      fallback_timeout_ms: FALLBACK_SEAT_TIMEOUT_MS,
      consensus_deadline_ms: CONSENSUS_DEADLINE_MS
    },
    degraded_provider_count: degradedProviders,
    providers,
    lanes: {
      FAST_PATH: formatLane(laneStats.FAST_PATH),
      CONSENSUS: formatLane(laneStats.CONSENSUS)
    }
  };
}

export function resetProviderResilienceForTests() {
  providerStats.clear();
  laneStats.FAST_PATH = { total: 0, errors: 0, fallbackUsed: 0, samples: [] };
  laneStats.CONSENSUS = { total: 0, errors: 0, fallbackUsed: 0, samples: [] };
}
