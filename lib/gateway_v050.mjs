/**
 * EthersFlow 0.5.0 Gateway Core Module
 * ====================================
 * Implements:
 * - §3.1 Per-key metering (api_keys/{keyId}) + daily rollup (usage_daily/{YYYY-MM-DD})
 * - §3.2 Strictly validated windowed /api/usage backed by usage_daily
 * - §3.3 Hardened API key storage (key_hash + key_prefix + maskedKey, zero plaintext persisted)
 * - §3.4 Build-derived version, build, and commit reporting
 * - §4.3-4.4 Anonymous install telemetry endpoint (/v1/telemetry/ping -> telemetry_installs)
 *
 * Persistence model:
 * - Durable local JSON under data/ for instant local/preview/test fidelity.
 * - Automatic non-blocking Firestore REST mirror using GCP ADC metadata token
 *   when deployed on Cloud Run / GCE (zero extra npm dependencies, fail-open on
 *   metering errors with max 1 warning per key per process).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const DATA_DIR = path.join(process.cwd(), 'data');
const USAGE_DAILY_FILE = path.join(DATA_DIR, 'usage_daily_store.json');
const TELEMETRY_INSTALLS_FILE = path.join(DATA_DIR, 'telemetry_installs_store.json');

const ALLOWED_PUBLIC_USAGE_WINDOWS = ['24h', '7d', '30d', '90d'];
const WINDOW_DAYS_MAP = {
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90
};

const VALID_LANES = new Set([
  'approved',
  'rejected',
  'flagged_human_review',
  'error',
  'rate_limited'
]);

const VALID_SOURCES = new Set(['rest', 'mcp']);

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_PLATFORMS = new Set(['darwin', 'linux', 'win32', 'other']);
const VALID_TELEMETRY_EVENTS = new Set(['install', 'heartbeat']);

const TELEMETRY_RATE_WINDOW_MS = 60 * 1000;
const TELEMETRY_RATE_LIMIT_PER_MIN = 60;
const telemetryRateBuckets = new Map(); // hashedIp -> [timestamps]

const warnedMeteringKeys = new Set(); // Exactly 1 warning per key per process (§3.1 / §6)
const usageDailyStore = new Map(); // YYYY-MM-DD (UTC) -> daily rollup doc
const telemetryInstallsStore = new Map(); // sha256(install_id + salt) -> doc

const EPHEMERAL_TELEMETRY_SALT = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_IP_RATE_SALT = crypto.randomBytes(16).toString('hex');

let cachedBuildIdentity = null;
let cachedFirebaseConfig = null;
let cachedAdcToken = { token: null, expiresAtMs: 0, unavailable: false };

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function getUtcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function getLastNUtcDateKeys(n, now = new Date()) {
  const keys = [];
  const baseUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = 0; i < n; i++) {
    const d = new Date(baseUtc - i * 86400 * 1000);
    keys.push(d.toISOString().slice(0, 10));
  }
  return keys;
}

// ============================================================================
// §3.4 BUILD-DERIVED VERSION, BUILD & COMMIT REPORTING
// ============================================================================
export function resolveBuildIdentity(bootTimestamp = new Date().toISOString()) {
  if (cachedBuildIdentity) {
    return { ...cachedBuildIdentity };
  }

  let pkgVersion = '0.0.0';
  try {
    const pkgPath = path.join(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      pkgVersion = pkg.version.trim();
    }
  } catch {}

  let bakedMeta = null;
  try {
    const metaPath = path.join(process.cwd(), 'build-meta.json');
    if (fs.existsSync(metaPath)) {
      bakedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {}

  let commit = String(
    process.env.GIT_COMMIT ||
    process.env.COMMIT_SHA ||
    process.env.SHORT_SHA ||
    process.env.SOURCE_COMMIT ||
    (bakedMeta && bakedMeta.commit) ||
    ''
  ).trim();

  if (!commit) {
    try {
      commit = execSync('git rev-parse --short HEAD', {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500
      }).toString('utf8').trim();
    } catch {
      commit = '';
    }
  }

  const revision = String(process.env.K_REVISION || (bakedMeta && bakedMeta.revision) || '').trim() || `ethersflow-${pkgVersion}-${commit || 'local'}`;
  const finalCommit = commit || revision;
  const build = String(
    process.env.BUILD_ID ||
    process.env.K_REVISION ||
    (bakedMeta && bakedMeta.build) ||
    `${pkgVersion}+${finalCommit}`
  ).trim();
  const deployedAt = process.env.DEPLOYED_AT || (bakedMeta && bakedMeta.built_at) || bootTimestamp;

  cachedBuildIdentity = {
    version: pkgVersion,
    build,
    commit: finalCommit,
    revision,
    git_commit: finalCommit,
    deployed_at: deployedAt,
    council_bundle: `sha256-v${pkgVersion}-${finalCommit}`
  };
  return { ...cachedBuildIdentity };
}

export function resetBuildIdentityCache() {
  cachedBuildIdentity = null;
}

// ============================================================================
// OPTIONAL FIRESTORE REST BRIDGE (GCP ADC — zero extra dependencies)
// ============================================================================
function loadFirebaseConfig() {
  if (cachedFirebaseConfig !== null) return cachedFirebaseConfig;
  try {
    const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && parsed.projectId) {
        cachedFirebaseConfig = {
          projectId: String(parsed.projectId),
          databaseId: String(parsed.firestoreDatabaseId || '(default)')
        };
        return cachedFirebaseConfig;
      }
    }
  } catch {}
  cachedFirebaseConfig = false;
  return cachedFirebaseConfig;
}

async function getGcpAccessToken() {
  if (process.env.ETHERSFLOW_DISABLE_FIRESTORE_REST === '1') return null;
  if (process.env.FIRESTORE_ACCESS_TOKEN) return process.env.FIRESTORE_ACCESS_TOKEN;
  if (cachedAdcToken.unavailable) return null;
  const now = Date.now();
  if (cachedAdcToken.token && now < cachedAdcToken.expiresAtMs - 60000) {
    return cachedAdcToken.token;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal
      }
    );
    clearTimeout(timer);
    if (!res.ok) {
      cachedAdcToken.unavailable = true;
      return null;
    }
    const data = await res.json();
    if (data && data.access_token) {
      cachedAdcToken = {
        token: data.access_token,
        expiresAtMs: now + (Number(data.expires_in) || 3000) * 1000,
        unavailable: false
      };
      return cachedAdcToken.token;
    }
  } catch {
    cachedAdcToken.unavailable = true;
  }
  return null;
}

function getFirestoreDocPath(collection, docId) {
  const cfg = loadFirebaseConfig();
  if (!cfg) return null;
  return `projects/${cfg.projectId}/databases/${cfg.databaseId}/documents/${collection}/${encodeURIComponent(docId)}`;
}

async function firestoreCommitWrites(writes) {
  const cfg = loadFirebaseConfig();
  if (!cfg || !Array.isArray(writes) || writes.length === 0) return false;
  const token = await getGcpAccessToken();
  if (!token) return false;
  const endpoint = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.databaseId}/documents:commit`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ writes }),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`Firestore REST commit HTTP ${res.status}: ${txt.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return true;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// ============================================================================
// LOCAL DURABLE PERSISTENCE FOR usage_daily & telemetry_installs
// ============================================================================
export function initV050Stores() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(USAGE_DAILY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(USAGE_DAILY_FILE, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        usageDailyStore.clear();
        for (const [dayKey, doc] of Object.entries(raw)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(dayKey) && doc && typeof doc === 'object') {
            usageDailyStore.set(dayKey, normalizeDailyDoc(dayKey, doc));
          }
        }
      }
    }
    if (fs.existsSync(TELEMETRY_INSTALLS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TELEMETRY_INSTALLS_FILE, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        telemetryInstallsStore.clear();
        for (const [docId, doc] of Object.entries(raw)) {
          if (docId && doc && typeof doc === 'object') {
            telemetryInstallsStore.set(docId, doc);
          }
        }
      }
    }
  } catch (err) {
    console.warn('[V050Store] Could not load persisted v0.5.0 stores:', err.message);
  }
}

function persistUsageDailyToFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, v] of usageDailyStore.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(USAGE_DAILY_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[V050Store] Could not persist usage_daily:', err.message);
  }
}

function persistTelemetryInstallsToFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, v] of telemetryInstallsStore.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(TELEMETRY_INSTALLS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[V050Store] Could not persist telemetry_installs:', err.message);
  }
}

function createEmptyDailyDoc(dayKey) {
  return {
    date: dayKey,
    requests: 0,
    byLane: {
      approved: 0,
      rejected: 0,
      flagged_human_review: 0,
      error: 0,
      rate_limited: 0
    },
    bySource: {
      rest: 0,
      mcp: 0
    },
    errors: 0,
    rateLimited: 0,
    keyIds: [],
    updatedAt: null
  };
}

function normalizeDailyDoc(dayKey, raw = {}) {
  const base = createEmptyDailyDoc(dayKey);
  base.requests = Number(raw.requests) || 0;
  base.byLane = {
    approved: Number(raw.byLane?.approved) || 0,
    rejected: Number(raw.byLane?.rejected) || 0,
    flagged_human_review: Number(raw.byLane?.flagged_human_review) || 0,
    error: Number(raw.byLane?.error) || 0,
    rate_limited: Number(raw.byLane?.rate_limited) || 0
  };
  base.bySource = {
    rest: Number(raw.bySource?.rest) || 0,
    mcp: Number(raw.bySource?.mcp) || 0
  };
  base.errors = Number(raw.errors) || base.byLane.error;
  base.rateLimited = Number(raw.rateLimited) || base.byLane.rate_limited;
  base.keyIds = Array.isArray(raw.keyIds) ? Array.from(new Set(raw.keyIds.map(String))) : [];
  base.updatedAt = raw.updatedAt || null;
  return base;
}

// ============================================================================
// §3.3 HARDENED API KEY RECORD NORMALIZATION & ZERO-PLAINTEXT PERSISTENCE
// ============================================================================
export function createEmptyKeyMeteringFields() {
  return {
    totalRequests: 0,
    firstRequestAt: null,
    lastUsedAt: null,
    requestsByLane: {
      approved: 0,
      rejected: 0,
      flagged_human_review: 0,
      error: 0,
      rate_limited: 0
    },
    requestsBySource: {
      rest: 0,
      mcp: 0
    },
    lastLane: null,
    lastSource: null
  };
}

export function normalizeStoredApiKeyRecord(keyHash, rec = {}) {
  const baseMeter = createEmptyKeyMeteringFields();
  const out = {
    id: rec.id,
    accountId: rec.accountId || null,
    key_hash: rec.key_hash || keyHash,
    key_prefix: rec.key_prefix || (typeof rec.key === 'string' ? rec.key.slice(0, 12) : (typeof rec.maskedKey === 'string' ? rec.maskedKey.slice(0, 12) : 'ef_live_')),
    maskedKey: rec.maskedKey || (typeof rec.key === 'string' ? `${rec.key.slice(0, 10)}...${rec.key.slice(-4)}` : 'ef_live_...'),
    name: rec.name || 'Sovereign Gate Key',
    userId: rec.userId || null,
    userEmail: rec.userEmail || null,
    organization: rec.organization || 'Enterprise Client Org',
    zeroRetention: rec.zeroRetention !== false,
    status: rec.status || 'active',
    rotatedFrom: rec.rotatedFrom || null,
    successorKeyId: rec.successorKeyId || null,
    createdAt: rec.createdAt || new Date().toISOString(),
    revokedAt: rec.revokedAt || null,
    rotatedAt: rec.rotatedAt || null,
    totalRequests: Number(rec.totalRequests) || 0,
    firstRequestAt: rec.firstRequestAt || null,
    lastUsedAt: rec.lastUsedAt || null,
    requestsByLane: {
      approved: Number(rec.requestsByLane?.approved) || 0,
      rejected: Number(rec.requestsByLane?.rejected) || 0,
      flagged_human_review: Number(rec.requestsByLane?.flagged_human_review) || 0,
      error: Number(rec.requestsByLane?.error) || 0,
      rate_limited: Number(rec.requestsByLane?.rate_limited) || 0
    },
    requestsBySource: {
      rest: Number(rec.requestsBySource?.rest) || 0,
      mcp: Number(rec.requestsBySource?.mcp) || 0
    },
    lastLane: rec.lastLane || null,
    lastSource: rec.lastSource || null
  };
  // Explicitly omit plaintext `key` from persisted object (§3.3)
  delete out.key;
  return { ...baseMeter, ...out };
}

export function normalizeMeterLane(rawLane, { isError = false, isRateLimited = false } = {}) {
  if (isRateLimited) return 'rate_limited';
  if (isError) return 'error';
  const s = String(rawLane || '').trim().toLowerCase();
  if (VALID_LANES.has(s)) return s;
  if (s.includes('approve')) return 'approved';
  if (s.includes('reject')) return 'rejected';
  if (s.includes('flag') || s.includes('human') || s.includes('escalat')) return 'flagged_human_review';
  if (s.includes('rate')) return 'rate_limited';
  return 'error';
}

export function normalizeMeterSource(rawSource) {
  const s = String(rawSource || 'rest').trim().toLowerCase();
  return VALID_SOURCES.has(s) ? s : 'rest';
}

// ============================================================================
// §3.1 KEY METERING & usage_daily WRITE PATH (NON-INTERFERING)
// ============================================================================
let customMeterWriteHook = null;

export function setMeterWriteHookForTesting(fn) {
  customMeterWriteHook = typeof fn === 'function' ? fn : null;
}

export function resetMeterWarningsForTesting() {
  warnedMeteringKeys.clear();
}

function logMeterWarningOnce(keyId, err) {
  const warnKey = String(keyId || 'unknown');
  if (warnedMeteringKeys.has(warnKey)) return;
  warnedMeteringKeys.add(warnKey);
  console.warn(`[Metering] Non-fatal metering write failure for key ${warnKey}: ${err?.message || err}`);
}

/**
 * Records a resolved Bearer-key request against:
 * 1) api_keys/{keyId} (in-memory store + local durable JSON + Firestore REST if ADC available)
 * 2) usage_daily/{YYYY-MM-DD} (UTC)
 *
 * Guarantees:
 * - Never meters requests with no resolved key (401s).
 * - Meters 429s as lane = 'rate_limited'.
 * - Never writes to a missing key document (if deleted between auth & write, skips silently).
 * - Wrapped in try/catch; never throws, delays, or alters a verdict.
 * - Logs at most ONE warning per keyId per process on error.
 */
export function recordResolvedKeyMetering({
  keyId = null,
  keyHash = null,
  lane = 'approved',
  source = 'rest',
  apiKeysStore = null,
  persistApiKeysFn = null,
  nowDate = new Date()
} = {}) {
  // Rule 1: Never meter unresolved requests (401s)
  if (!keyId || typeof keyId !== 'string') return false;

  const normLane = normalizeMeterLane(lane);
  const normSource = normalizeMeterSource(source);
  const nowIso = nowDate.toISOString();
  const dayKey = getUtcDateKey(nowDate);

  try {
    // Allow deterministic test simulation of Firestore PERMISSION_DENIED without touching verdicts
    if (customMeterWriteHook) {
      customMeterWriteHook({ keyId, keyHash, lane: normLane, source: normSource, dayKey });
    }
    if (process.env.ETHERSFLOW_SIMULATE_METERING_DENY === '1') {
      throw new Error('7 PERMISSION_DENIED: Simulated Firestore metering denial');
    }

    // Rule 2: Locate existing key record; if deleted between auth and write, skip key doc silently
    let targetRecord = null;
    if (apiKeysStore && keyHash && apiKeysStore.has(keyHash)) {
      targetRecord = apiKeysStore.get(keyHash);
    } else if (apiKeysStore) {
      for (const rec of apiKeysStore.values()) {
        if (rec && rec.id === keyId) {
          targetRecord = rec;
          break;
        }
      }
    }

    let wasFirstRequest = false;
    if (targetRecord) {
      targetRecord.totalRequests = (Number(targetRecord.totalRequests) || 0) + 1;
      targetRecord.lastUsedAt = nowIso;
      if (!targetRecord.firstRequestAt) {
        targetRecord.firstRequestAt = nowIso;
        wasFirstRequest = true;
      }
      if (!targetRecord.requestsByLane || typeof targetRecord.requestsByLane !== 'object') {
        targetRecord.requestsByLane = createEmptyKeyMeteringFields().requestsByLane;
      }
      targetRecord.requestsByLane[normLane] = (Number(targetRecord.requestsByLane[normLane]) || 0) + 1;
      if (!targetRecord.requestsBySource || typeof targetRecord.requestsBySource !== 'object') {
        targetRecord.requestsBySource = createEmptyKeyMeteringFields().requestsBySource;
      }
      targetRecord.requestsBySource[normSource] = (Number(targetRecord.requestsBySource[normSource]) || 0) + 1;
      targetRecord.lastLane = normLane;
      targetRecord.lastSource = normSource;
      if (typeof persistApiKeysFn === 'function') {
        persistApiKeysFn();
      }
    }

    // Maintain usage_daily/{YYYY-MM-DD} (UTC)
    let dailyDoc = usageDailyStore.get(dayKey);
    if (!dailyDoc) {
      dailyDoc = createEmptyDailyDoc(dayKey);
      usageDailyStore.set(dayKey, dailyDoc);
    }
    dailyDoc.requests += 1;
    dailyDoc.byLane[normLane] = (Number(dailyDoc.byLane[normLane]) || 0) + 1;
    dailyDoc.bySource[normSource] = (Number(dailyDoc.bySource[normSource]) || 0) + 1;
    if (normLane === 'error') dailyDoc.errors += 1;
    if (normLane === 'rate_limited') dailyDoc.rateLimited += 1;
    if (!dailyDoc.keyIds.includes(keyId)) {
      dailyDoc.keyIds.push(keyId);
    }
    dailyDoc.updatedAt = nowIso;
    persistUsageDailyToFile();

    // Non-blocking Firestore REST mirror (fire-and-forget, strictly isolated)
    mirrorMeteringToFirestoreAsync({
      keyId,
      hasLocalKeyDoc: Boolean(targetRecord),
      wasFirstRequest,
      normLane,
      normSource,
      dayKey
    }).catch((err) => {
      // 404 / NOT_FOUND on api_keys/{keyId} means key was deleted between auth & write -> skip silently
      if (err && (err.status === 404 || String(err.message || '').includes('NOT_FOUND'))) return;
      logMeterWarningOnce(keyId, err);
    });

    return true;
  } catch (err) {
    logMeterWarningOnce(keyId, err);
    return false;
  }
}

async function mirrorMeteringToFirestoreAsync({
  keyId,
  hasLocalKeyDoc,
  wasFirstRequest,
  normLane,
  normSource,
  dayKey
}) {
  const writes = [];
  const keyDocPath = getFirestoreDocPath('api_keys', keyId);
  const dailyDocPath = getFirestoreDocPath('usage_daily', dayKey);
  if (!keyDocPath || !dailyDocPath) return;

  if (hasLocalKeyDoc) {
    const keyTransforms = [
      { fieldPath: 'totalRequests', increment: { integerValue: '1' } },
      { fieldPath: 'lastUsedAt', setToServerValue: 'REQUEST_TIME' },
      { fieldPath: `requestsByLane.${normLane}`, increment: { integerValue: '1' } },
      { fieldPath: `requestsBySource.${normSource}`, increment: { integerValue: '1' } }
    ];
    if (wasFirstRequest) {
      keyTransforms.push({ fieldPath: 'firstRequestAt', setToServerValue: 'REQUEST_TIME' });
    }
    writes.push({
      update: {
        name: keyDocPath,
        fields: {
          lastLane: { stringValue: normLane },
          lastSource: { stringValue: normSource }
        }
      },
      updateMask: { fieldPaths: ['lastLane', 'lastSource'] },
      updateTransforms: keyTransforms,
      currentDocument: { exists: true } // Never write to a missing document (§3.1)
    });
  }

  const dailyTransforms = [
    { fieldPath: 'requests', increment: { integerValue: '1' } },
    { fieldPath: `byLane.${normLane}`, increment: { integerValue: '1' } },
    { fieldPath: `bySource.${normSource}`, increment: { integerValue: '1' } },
    {
      fieldPath: 'keyIds',
      appendMissingElements: { values: [{ stringValue: keyId }] }
    },
    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
  ];
  if (normLane === 'error') {
    dailyTransforms.push({ fieldPath: 'errors', increment: { integerValue: '1' } });
  }
  if (normLane === 'rate_limited') {
    dailyTransforms.push({ fieldPath: 'rateLimited', increment: { integerValue: '1' } });
  }

  writes.push({
    update: {
      name: dailyDocPath,
      fields: {
        date: { stringValue: dayKey }
      }
    },
    updateMask: { fieldPaths: ['date'] },
    updateTransforms: dailyTransforms
  });

  await firestoreCommitWrites(writes);
}

/**
 * Allows seeding or inspecting usage_daily documents in automated tests.
 */
export function getUsageDailyStore() {
  return usageDailyStore;
}

export function seedUsageDailyDocForTesting(dayKey, doc) {
  usageDailyStore.set(dayKey, normalizeDailyDoc(dayKey, doc));
  persistUsageDailyToFile();
}

// ============================================================================
// §3.2 /api/usage WINDOW CORRECTNESS (Backed by usage_daily)
// ============================================================================
export function buildPublicUsageResponse(windowParamRaw, { buildMeta, runtimeStats = null, now = new Date() } = {}) {
  const rawProvided = windowParamRaw !== undefined && windowParamRaw !== null && String(windowParamRaw).trim() !== '';
  const normalized = rawProvided ? String(windowParamRaw).trim().toLowerCase() : '24h';

  if (!ALLOWED_PUBLIC_USAGE_WINDOWS.includes(normalized)) {
    return {
      ok: false,
      status: 400,
      payload: {
        error: 'INVALID_WINDOW',
        error_code: 'INVALID_WINDOW',
        code: 'INVALID_WINDOW',
        status: 'FAIL_CLOSED',
        message: `Unsupported window "${String(windowParamRaw)}". Accepted values: ${ALLOWED_PUBLIC_USAGE_WINDOWS.join(', ')}.`,
        accepted_windows: [...ALLOWED_PUBLIC_USAGE_WINDOWS],
        window_supported: false,
        generated_at: now.toISOString()
      }
    };
  }

  const daysCount = WINDOW_DAYS_MAP[normalized];
  const dayKeys = getLastNUtcDateKeys(daysCount, now);

  let totalRequests = 0;
  const byLane = {
    approved: 0,
    rejected: 0,
    flagged_human_review: 0,
    errors: 0,
    rate_limited: 0
  };
  const bySource = {
    rest: 0,
    mcp: 0
  };
  const distinctKeyIds = new Set();
  const dailyBreakdown = [];

  for (const dayKey of dayKeys) {
    const doc = usageDailyStore.get(dayKey);
    if (doc) {
      totalRequests += Number(doc.requests) || 0;
      byLane.approved += Number(doc.byLane?.approved) || 0;
      byLane.rejected += Number(doc.byLane?.rejected) || 0;
      byLane.flagged_human_review += Number(doc.byLane?.flagged_human_review) || 0;
      byLane.errors += Number(doc.errors ?? doc.byLane?.error) || 0;
      byLane.rate_limited += Number(doc.rateLimited ?? doc.byLane?.rate_limited) || 0;
      bySource.rest += Number(doc.bySource?.rest) || 0;
      bySource.mcp += Number(doc.bySource?.mcp) || 0;
      for (const kid of (doc.keyIds || [])) {
        distinctKeyIds.add(kid);
      }
      dailyBreakdown.push({
        date: dayKey,
        requests: doc.requests,
        by_lane: {
          approved: doc.byLane.approved,
          rejected: doc.byLane.rejected,
          flagged_human_review: doc.byLane.flagged_human_review,
          errors: doc.errors,
          rate_limited: doc.rateLimited
        },
        by_source: { ...doc.bySource },
        distinct_keys: doc.keyIds.length
      });
    }
  }

  const meta = buildMeta || resolveBuildIdentity();
  const p50 = runtimeStats?.latency_ms?.p50 ?? 0;
  const p95 = runtimeStats?.latency_ms?.p95 ?? 0;
  const p99 = runtimeStats?.latency_ms?.p99 ?? 0;

  return {
    ok: true,
    status: 200,
    payload: {
      status: 'ok',
      window: normalized,
      window_applied: normalized,
      window_supported: true,
      accepted_windows: [...ALLOWED_PUBLIC_USAGE_WINDOWS],
      days_requested: daysCount,
      days_with_data: dailyBreakdown.length,
      date_range: {
        from: dayKeys[dayKeys.length - 1],
        to: dayKeys[0]
      },
      generated_at: now.toISOString(),
      gateway_version: meta.version,
      build: meta.build,
      commit: meta.commit,
      revision: meta.revision,
      total_verify_requests: totalRequests,
      distinct_keys: distinctKeyIds.size,
      sandbox_activations: runtimeStats?.sandbox_activations ?? 0,
      by_tier: runtimeStats?.by_tier || { sandbox: 0, live: 0 },
      by_lane: byLane,
      by_source: bySource,
      by_persona_preset: runtimeStats?.by_persona_preset || {
        financial_compliance: 0,
        cybersecurity_auditor: 0,
        clinical_safety: 0,
        legal_citation: 0,
        general_adversarial: 0,
        default: 0
      },
      latency_ms: { p50, p95, p99 },
      fast_path_share: runtimeStats?.fast_path_share ?? 0.0,
      distinct_caller_buckets: runtimeStats?.distinct_caller_buckets || { bucket_1: 0, bucket_2: 0, bucket_3: 0 },
      daily_breakdown: dailyBreakdown
    }
  };
}

// ============================================================================
// §4.3-4.4 ANONYMOUS INSTALL TELEMETRY ENDPOINT (/v1/telemetry/ping)
// ============================================================================
function checkTelemetryRateLimit(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const rawIp = xff || req.socket?.remoteAddress || 'unknown';
  // Hash in memory with ephemeral process salt; raw IP is NEVER logged or stored
  const ipKey = crypto.createHmac('sha256', EPHEMERAL_IP_RATE_SALT).update(rawIp).digest('hex');
  const now = Date.now();
  const prev = (telemetryRateBuckets.get(ipKey) || []).filter((ts) => now - ts < TELEMETRY_RATE_WINDOW_MS);
  if (prev.length >= TELEMETRY_RATE_LIMIT_PER_MIN) {
    telemetryRateBuckets.set(ipKey, prev);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((TELEMETRY_RATE_WINDOW_MS - (now - prev[0])) / 1000)) };
  }
  prev.push(now);
  telemetryRateBuckets.set(ipKey, prev);
  // Periodic bound on map size
  if (telemetryRateBuckets.size > 10000) {
    for (const [k, arr] of telemetryRateBuckets.entries()) {
      const fresh = arr.filter((ts) => now - ts < TELEMETRY_RATE_WINDOW_MS);
      if (fresh.length === 0) telemetryRateBuckets.delete(k);
    }
  }
  return { allowed: true };
}

const ALLOWED_TOP_TELEMETRY_KEYS = new Set([
  'schema',
  'install_id',
  'event',
  'version',
  'sdk_version',
  'runtime',
  'os',
  'client',
  'session',
  'ci',
  'ts'
]);

function isBoundedString(val, maxLen = 64) {
  return typeof val === 'string' && val.length > 0 && val.length <= maxLen;
}

export function validateTelemetryPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Payload must be a JSON object.' };
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_TELEMETRY_KEYS.has(key)) {
      return { ok: false, error: `Unexpected field "${key}" outside telemetry schema v1.` };
    }
  }
  if (body.schema !== 1) {
    return { ok: false, error: 'Unsupported telemetry schema; expected 1.' };
  }
  if (typeof body.install_id !== 'string' || !UUID_V4_RE.test(body.install_id)) {
    return { ok: false, error: 'Invalid install_id; expected UUIDv4.' };
  }
  if (!VALID_TELEMETRY_EVENTS.has(body.event)) {
    return { ok: false, error: 'Invalid event; expected "install" or "heartbeat".' };
  }
  if (!isBoundedString(body.version, 32) || !isBoundedString(body.sdk_version, 32)) {
    return { ok: false, error: 'Invalid version or sdk_version.' };
  }
  if (!body.runtime || typeof body.runtime !== 'object' || !isBoundedString(body.runtime.name, 32) || !isBoundedString(body.runtime.version, 32)) {
    return { ok: false, error: 'Invalid runtime object.' };
  }
  if (Object.keys(body.runtime).some((k) => k !== 'name' && k !== 'version')) {
    return { ok: false, error: 'Unexpected field in runtime.' };
  }
  if (!body.os || typeof body.os !== 'object' || !VALID_PLATFORMS.has(body.os.platform) || !isBoundedString(body.os.arch, 32)) {
    return { ok: false, error: 'Invalid os object.' };
  }
  if (Object.keys(body.os).some((k) => k !== 'platform' && k !== 'arch')) {
    return { ok: false, error: 'Unexpected field in os.' };
  }
  if (!body.client || typeof body.client !== 'object' || !isBoundedString(body.client.name, 64) || !isBoundedString(body.client.version, 64)) {
    return { ok: false, error: 'Invalid client object.' };
  }
  if (Object.keys(body.client).some((k) => k !== 'name' && k !== 'version')) {
    return { ok: false, error: 'Unexpected field in client.' };
  }
  if (!body.session || typeof body.session !== 'object' || typeof body.session.first_run !== 'boolean' || typeof body.session.also_carries_env !== 'boolean') {
    return { ok: false, error: 'Invalid session object.' };
  }
  if (Object.keys(body.session).some((k) => k !== 'first_run' && k !== 'also_carries_env')) {
    return { ok: false, error: 'Unexpected field in session.' };
  }
  if (typeof body.ci !== 'boolean') {
    return { ok: false, error: 'Invalid ci boolean.' };
  }
  if (!isBoundedString(body.ts, 40) || Number.isNaN(Date.parse(body.ts))) {
    return { ok: false, error: 'Invalid ISO timestamp ts.' };
  }

  return {
    ok: true,
    clean: {
      schema: 1,
      install_id: body.install_id.toLowerCase(),
      event: body.event,
      version: body.version.trim(),
      sdk_version: body.sdk_version.trim(),
      runtime: { name: body.runtime.name.trim(), version: body.runtime.version.trim() },
      os: { platform: body.os.platform, arch: body.os.arch.trim() },
      client: { name: body.client.name.trim(), version: body.client.version.trim() },
      session: { first_run: body.session.first_run, also_carries_env: body.session.also_carries_env },
      ci: body.ci,
      ts: new Date(Date.parse(body.ts)).toISOString()
    }
  };
}

export function computeTelemetryDocId(installId) {
  const salt = process.env.TELEMETRY_SALT || EPHEMERAL_TELEMETRY_SALT;
  return sha256Hex(`${String(installId).toLowerCase()}${salt}`);
}

export async function handleTelemetryPingRequest(req, body) {
  const rate = checkTelemetryRateLimit(req);
  if (!rate.allowed) {
    return {
      status: 429,
      headers: { 'Retry-After': String(rate.retryAfterSec) },
      body: { error: 'RATE_LIMITED', message: 'Telemetry rate limit exceeded (60 req/min/IP).' }
    };
  }

  const check = validateTelemetryPayload(body);
  if (!check.ok) {
    return {
      status: 400,
      headers: {},
      body: { error: 'INVALID_TELEMETRY_PAYLOAD', message: check.error }
    };
  }

  const p = check.clean;
  const docId = computeTelemetryDocId(p.install_id);
  const nowIso = new Date().toISOString();

  let doc = telemetryInstallsStore.get(docId);
  if (!doc) {
    doc = {
      first_seen: nowIso,
      last_seen: nowIso,
      versions: [p.version],
      client: p.client.name,
      client_version: p.client.version,
      os: p.os.platform,
      arch: p.os.arch,
      ci: p.ci,
      install_events: [],
      heartbeat_count: 0
    };
    telemetryInstallsStore.set(docId, doc);
  } else {
    doc.last_seen = nowIso;
    if (!doc.versions.includes(p.version)) {
      doc.versions.push(p.version);
      if (doc.versions.length > 50) doc.versions = doc.versions.slice(-50);
    }
    doc.client = p.client.name;
    doc.client_version = p.client.version;
    doc.os = p.os.platform;
    doc.arch = p.os.arch;
    doc.ci = p.ci;
  }

  if (p.event === 'install') {
    const alreadyRecordedVersion = doc.install_events.some((ev) => ev && ev.version === p.version);
    if (!alreadyRecordedVersion) {
      doc.install_events.push({
        version: p.version,
        sdk_version: p.sdk_version,
        ts: nowIso
      });
      if (doc.install_events.length > 50) doc.install_events = doc.install_events.slice(-50);
    }
  } else if (p.event === 'heartbeat') {
    doc.heartbeat_count = (Number(doc.heartbeat_count) || 0) + 1;
  }

  persistTelemetryInstallsToFile();

  // Mirror asynchronously to Firestore telemetry_installs/{docId} when ADC is available
  mirrorTelemetryToFirestoreAsync(docId, doc, p).catch(() => {
    // Silent non-interference on telemetry storage mirror failure
  });

  return { status: 204, headers: {}, body: null };
}

async function mirrorTelemetryToFirestoreAsync(docId, doc, p) {
  const docPath = getFirestoreDocPath('telemetry_installs', docId);
  if (!docPath) return;

  const writes = [
    {
      update: {
        name: docPath,
        fields: {
          first_seen: { timestampValue: doc.first_seen },
          last_seen: { timestampValue: doc.last_seen },
          versions: { arrayValue: { values: doc.versions.map((v) => ({ stringValue: v })) } },
          client: { stringValue: doc.client },
          client_version: { stringValue: doc.client_version },
          os: { stringValue: doc.os },
          arch: { stringValue: doc.arch },
          ci: { booleanValue: Boolean(doc.ci) },
          install_events: {
            arrayValue: {
              values: doc.install_events.map((ev) => ({
                mapValue: {
                  fields: {
                    version: { stringValue: String(ev.version) },
                    sdk_version: { stringValue: String(ev.sdk_version) },
                    ts: { timestampValue: String(ev.ts) }
                  }
                }
              }))
            }
          },
          heartbeat_count: { integerValue: String(Number(doc.heartbeat_count) || 0) }
        }
      }
    }
  ];

  await firestoreCommitWrites(writes);
}

export function getTelemetryInstallsStore() {
  return telemetryInstallsStore;
}
