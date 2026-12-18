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
const TELEMETRY_DAILY_FILE = path.join(DATA_DIR, 'telemetry_daily_store.json');
const TELEMETRY_PINGS_FILE = path.join(DATA_DIR, 'telemetry_pings_store.json');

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
const TELEMETRY_GLOBAL_RATE_LIMIT_PER_MIN = 2400;
const telemetryRateBuckets = new Map(); // install_id or 'global' -> [timestamps]

const warnedMeteringKeys = new Set(); // Exactly 1 warning per key per process (§3.1 / §6)
const usageDailyStore = new Map(); // YYYY-MM-DD (UTC) -> daily rollup doc
const telemetryInstallsStore = new Map(); // install_id (UUIDv4 lowercase) -> marker doc
const telemetryDailyStore = new Map(); // YYYY-MM-DD (UTC) -> telemetry daily rollup doc
const telemetryPingsStore = new Map(); // pingId -> raw ping event doc (no IP)

const EPHEMERAL_TELEMETRY_SALT = crypto.randomBytes(32).toString('hex');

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
function computeSourceBuildDigest(rootDir = process.cwd()) {
  const hash = crypto.createHash('sha256');
  const fingerprintFiles = ['package.json', 'server.mjs', path.join('lib', 'gateway_v050.mjs')];
  let hashedAny = false;
  for (const relPath of fingerprintFiles) {
    try {
      const fullPath = path.join(rootDir, relPath);
      if (fs.existsSync(fullPath)) {
        hash.update(relPath + '\n');
        hash.update(fs.readFileSync(fullPath));
        hashedAny = true;
      }
    } catch {}
  }
  if (!hashedAny) {
    hash.update(String(rootDir));
  }
  return hash.digest('hex');
}

export function resolveBuildIdentity(bootTimestamp = new Date().toISOString(), councilBundleDigest = null) {
  if (cachedBuildIdentity && (!councilBundleDigest || cachedBuildIdentity.council_bundle === councilBundleDigest)) {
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

  const isPlaceholderCommit = (v) => {
    const s = String(v || '').trim().toLowerCase();
    return !s || s === 'local' || s === 'dev' || s === 'unknown' || s === 'none';
  };

  let commit = String(
    process.env.GIT_COMMIT ||
    process.env.COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    process.env.SHORT_SHA ||
    process.env.SOURCE_COMMIT ||
    (!isPlaceholderCommit(bakedMeta?.commit) ? bakedMeta.commit : '') ||
    ''
  ).trim();

  if (commit.length > 12 && /^[0-9a-f]{40}$/i.test(commit)) {
    commit = commit.slice(0, 12);
  }

  if (isPlaceholderCommit(commit)) {
    try {
      const gitHead = execSync('git rev-parse --short=12 HEAD', {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500
      }).toString('utf8').trim();
      if (!isPlaceholderCommit(gitHead)) {
        commit = gitHead;
      }
    } catch {
      commit = '';
    }
  }

  const sourceDigestHex = computeSourceBuildDigest(process.cwd());
  if (isPlaceholderCommit(commit)) {
    commit = sourceDigestHex.slice(0, 12);
  }

  const bakedRevision = String(bakedMeta?.revision || '').trim();
  const revision = String(
    process.env.K_REVISION ||
    (bakedRevision && !bakedRevision.endsWith('-local') ? bakedRevision : '') ||
    `ethersflow-${pkgVersion}-${commit}`
  ).trim();
  const finalCommit = commit;
  const bakedBuild = String(bakedMeta?.build || '').trim();
  const build = String(
    process.env.BUILD_ID ||
    process.env.K_REVISION ||
    (bakedBuild && !bakedBuild.includes('+local') && !bakedBuild.endsWith('-local') ? bakedBuild : '') ||
    `${pkgVersion}+${finalCommit}`
  ).trim();
  const deployedAt = process.env.DEPLOYED_AT || (bakedMeta && bakedMeta.built_at) || bootTimestamp;
  const resolvedCouncilBundle = String(
    councilBundleDigest ||
    process.env.COUNCIL_BUNDLE_SHA256 ||
    (bakedMeta && typeof bakedMeta.council_bundle === 'string' && bakedMeta.council_bundle.startsWith('sha256:') ? bakedMeta.council_bundle : '') ||
    `sha256:${sourceDigestHex}`
  ).trim();

  cachedBuildIdentity = {
    version: pkgVersion,
    build,
    commit: finalCommit,
    revision,
    git_commit: finalCommit,
    deployed_at: deployedAt,
    council_bundle: resolvedCouncilBundle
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

function firestoreFieldPath(...segments) {
  return segments
    .map((seg) => {
      const s = String(seg);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return s;
      const escaped = s.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
      return `\`${escaped}\``;
    })
    .join('.');
}

async function firestoreBeginTransaction() {
  const cfg = loadFirebaseConfig();
  if (!cfg) return null;
  const token = await getGcpAccessToken();
  if (!token) return null;
  const endpoint = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.databaseId}/documents:beginTransaction`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ options: { readWrite: {} } }),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.transaction === 'string' && data.transaction ? data.transaction : null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function firestoreGetDocument(docPath, transaction = null) {
  if (!docPath) return null;
  const token = await getGcpAccessToken();
  if (!token) return null;
  const qs = transaction ? `?transaction=${encodeURIComponent(transaction)}` : '';
  const url = `https://firestore.googleapis.com/v1/${docPath}${qs}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (res.status === 404) return { exists: false, data: null };
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`Firestore REST get HTTP ${res.status}: ${txt.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const rawDoc = await res.json();
    return { exists: true, data: decodeFirestoreDoc(rawDoc).data };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function firestoreRollbackTransaction(transaction) {
  if (!transaction) return;
  const cfg = loadFirebaseConfig();
  if (!cfg) return;
  const token = await getGcpAccessToken();
  if (!token) return;
  const endpoint = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.databaseId}/documents:rollback`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ transaction }),
      signal: controller.signal
    });
  } catch {
    // Best-effort rollback
  } finally {
    clearTimeout(timer);
  }
}

async function firestoreCommitWrites(writes, transaction = null) {
  const cfg = loadFirebaseConfig();
  if (!cfg || !Array.isArray(writes) || writes.length === 0) return false;
  const token = await getGcpAccessToken();
  if (!token) return false;
  const endpoint = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.databaseId}/documents:commit`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  const payload = transaction ? { transaction, writes } : { writes };
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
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

async function firestoreListCollection(collection, maxPages = 20) {
  const cfg = loadFirebaseConfig();
  if (!cfg) return null;
  const token = await getGcpAccessToken();
  if (!token) return null;

  const docs = [];
  let pageToken = '';
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ pageSize: '500' });
    if (pageToken) qs.set('pageToken', pageToken);
    const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.databaseId}/documents/${encodeURIComponent(collection)}?${qs.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.status === 404) return docs;
      if (!res.ok) return null;
      const data = await res.json();
      if (Array.isArray(data.documents)) {
        docs.push(...data.documents);
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    } catch {
      clearTimeout(timer);
      return null;
    }
  }
  return docs;
}

function decodeFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values;
    return Array.isArray(arr) ? arr.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function decodeFirestoreDoc(rawDoc) {
  const fields = rawDoc?.fields || {};
  const obj = {};
  for (const [k, v] of Object.entries(fields)) {
    obj[k] = decodeFirestoreValue(v);
  }
  const name = String(rawDoc?.name || '');
  const id = decodeURIComponent(name.split('/').pop() || '');
  return { id, name, data: obj };
}

function encodeFirestoreIntMap(mapObj) {
  const fields = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    const n = Number(v) || 0;
    if (k) fields[k] = { integerValue: String(n) };
  }
  return { mapValue: { fields } };
}

function encodeFirestoreStringMap(mapObj) {
  const fields = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (k && typeof v === 'string' && v) {
      fields[k] = { stringValue: v };
    }
  }
  return { mapValue: { fields } };
}

// ============================================================================
// LOCAL DURABLE PERSISTENCE FOR usage_daily & telemetry stores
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
            telemetryInstallsStore.set(docId, normalizeTelemetryInstallDoc(doc));
          }
        }
      }
    }
    if (fs.existsSync(TELEMETRY_DAILY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TELEMETRY_DAILY_FILE, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        telemetryDailyStore.clear();
        for (const [dayKey, doc] of Object.entries(raw)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(dayKey) && doc && typeof doc === 'object') {
            telemetryDailyStore.set(dayKey, normalizeTelemetryDailyDoc(dayKey, doc));
          }
        }
      }
    }
    if (fs.existsSync(TELEMETRY_PINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TELEMETRY_PINGS_FILE, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        telemetryPingsStore.clear();
        for (const [pingId, doc] of Object.entries(raw)) {
          if (pingId && doc && typeof doc === 'object') {
            telemetryPingsStore.set(pingId, doc);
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

function persistTelemetryDailyToFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, v] of telemetryDailyStore.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(TELEMETRY_DAILY_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[V050Store] Could not persist telemetry_daily:', err.message);
  }
}

function persistTelemetryPingsToFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, v] of telemetryPingsStore.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(TELEMETRY_PINGS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[V050Store] Could not persist telemetry_pings:', err.message);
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
  const resolvedMasked = rec.maskedKey || (typeof rec.key === 'string' ? `${rec.key.slice(0, 10)}...${rec.key.slice(-4)}` : 'ef_live_...');
  const resolvedLast4 = rec.key_last4 || (typeof rec.key === 'string' && rec.key.length >= 4 ? rec.key.slice(-4) : (typeof resolvedMasked === 'string' && resolvedMasked.length >= 4 && !resolvedMasked.endsWith('...') ? resolvedMasked.slice(-4) : null));
  const resolvedLastUsed = rec.last_used_at || rec.lastUsedAt || null;
  const out = {
    id: rec.id,
    accountId: rec.accountId || null,
    key_hash: rec.key_hash || keyHash,
    key_prefix: rec.key_prefix || (typeof rec.key === 'string' ? rec.key.slice(0, 12) : (typeof rec.maskedKey === 'string' ? rec.maskedKey.slice(0, 12) : 'ef_live_')),
    maskedKey: resolvedMasked,
    key_last4: resolvedLast4,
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
    expired_at: rec.expired_at || rec.expiredAt || null,
    totalRequests: Number(rec.totalRequests) || 0,
    firstRequestAt: rec.firstRequestAt || null,
    lastUsedAt: resolvedLastUsed,
    last_used_at: resolvedLastUsed,
    last_used_ip: rec.last_used_ip || rec.lastUsedIp || null,
    project_id: rec.project_id || null,
    environment: ['production', 'staging', 'sandbox'].includes(String(rec.environment || '').toLowerCase()) ? String(rec.environment).toLowerCase() : 'production',
    scopes: Array.isArray(rec.scopes) && rec.scopes.length > 0 ? rec.scopes.map(s => String(s).trim()).filter(Boolean) : ['verify:write', 'usage:read', 'receipts:read'],
    expires_at: rec.expires_at || rec.expiresAt || null,
    overlap_until: rec.overlap_until || rec.overlapUntil || null,
    ip_allowlist: Array.isArray(rec.ip_allowlist) ? rec.ip_allowlist.map(x => String(x).trim()).filter(Boolean) : [],
    monthly_action_limit: (rec.monthly_action_limit !== undefined && rec.monthly_action_limit !== null) ? Number(rec.monthly_action_limit) : null,
    spend_cap_usd: (rec.spend_cap_usd !== undefined && rec.spend_cap_usd !== null) ? Number(rec.spend_cap_usd) : null,
    usage_period: (rec.usage_period && typeof rec.usage_period === 'object') ? rec.usage_period : undefined,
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
      targetRecord.last_used_at = nowIso;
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
// TELEMETRY v1.1 — INGEST (OPTION A: ZERO IP), ROLLUPS, ADMIN STATS, RETENTION, DELETE
// ============================================================================

function normalizeArchBucket(arch) {
  const a = String(arch || '').trim().toLowerCase();
  if (a === 'x64' || a === 'amd64' || a === 'x86_64') return 'x64';
  if (a === 'arm64' || a === 'aarch64') return 'arm64';
  return 'other';
}

function normalizeOsBucket(osName) {
  const o = String(osName || '').trim().toLowerCase();
  return VALID_PLATFORMS.has(o) ? o : 'other';
}

function sanitizeClientKey(name) {
  const s = String(name || 'unknown').trim().slice(0, 64);
  return s || 'unknown';
}

function sanitizeFirestoreMapKey(key) {
  return String(key || 'unknown').trim().slice(0, 64) || 'unknown';
}

function createEmptyTelemetryDailyDoc(dayKey) {
  return {
    date: dayKey,
    installs: 0,
    heartbeats: 0,
    distinct: 0,
    ci_installs: 0,
    ci_heartbeats: 0,
    ci_distinct: 0,
    by_version: {},
    by_os: { darwin: 0, linux: 0, win32: 0, other: 0 },
    by_arch: { x64: 0, arm64: 0, other: 0 },
    by_client: {},
    ci_by_version: {},
    ci_by_os: { darwin: 0, linux: 0, win32: 0, other: 0 },
    ci_by_arch: { x64: 0, arm64: 0, other: 0 },
    ci_by_client: {},
    heartbeats_by_version: {},
    ci_heartbeats_by_version: {},
    distinct_by_version: {},
    ci_distinct_by_version: {},
    updated_at: null
  };
}

function normalizeTelemetryDailyDoc(dayKey, raw = {}) {
  const base = createEmptyTelemetryDailyDoc(dayKey);
  const copyIntMap = (src) => {
    const out = {};
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [k, v] of Object.entries(src)) {
        out[sanitizeFirestoreMapKey(k)] = Number(v) || 0;
      }
    }
    return out;
  };
  return {
    date: dayKey,
    installs: Number(raw.installs) || 0,
    heartbeats: Number(raw.heartbeats) || 0,
    distinct: Number(raw.distinct) || 0,
    ci_installs: Number(raw.ci_installs) || 0,
    ci_heartbeats: Number(raw.ci_heartbeats) || 0,
    ci_distinct: Number(raw.ci_distinct) || 0,
    by_version: copyIntMap(raw.by_version),
    by_os: {
      darwin: Number(raw.by_os?.darwin) || 0,
      linux: Number(raw.by_os?.linux) || 0,
      win32: Number(raw.by_os?.win32) || 0,
      other: Number(raw.by_os?.other) || 0
    },
    by_arch: {
      x64: Number(raw.by_arch?.x64) || 0,
      arm64: Number(raw.by_arch?.arm64) || 0,
      other: Number(raw.by_arch?.other) || 0
    },
    by_client: copyIntMap(raw.by_client),
    ci_by_version: copyIntMap(raw.ci_by_version),
    ci_by_os: {
      darwin: Number(raw.ci_by_os?.darwin) || 0,
      linux: Number(raw.ci_by_os?.linux) || 0,
      win32: Number(raw.ci_by_os?.win32) || 0,
      other: Number(raw.ci_by_os?.other) || 0
    },
    ci_by_arch: {
      x64: Number(raw.ci_by_arch?.x64) || 0,
      arm64: Number(raw.ci_by_arch?.arm64) || 0,
      other: Number(raw.ci_by_arch?.other) || 0
    },
    ci_by_client: copyIntMap(raw.ci_by_client),
    heartbeats_by_version: copyIntMap(raw.heartbeats_by_version),
    ci_heartbeats_by_version: copyIntMap(raw.ci_heartbeats_by_version),
    distinct_by_version: copyIntMap(raw.distinct_by_version),
    ci_distinct_by_version: copyIntMap(raw.ci_distinct_by_version),
    updated_at: raw.updated_at || base.updated_at
  };
}

function normalizeTelemetryInstallDoc(raw = {}) {
  const versionsSent = Array.isArray(raw.versions_sent)
    ? raw.versions_sent.map(String)
    : Array.isArray(raw.install_events)
      ? Array.from(new Set(raw.install_events.map((e) => e && e.version).filter(Boolean).map(String)))
      : Array.isArray(raw.versions)
        ? raw.versions.map(String)
        : [];
  const firstVer = String(raw.first_version || versionsSent[0] || raw.last_version || 'unknown');
  const lastVer = String(raw.last_version || versionsSent[versionsSent.length - 1] || firstVer);
  const lastSeenDayByVersion = {};
  if (raw.last_seen_day_by_version && typeof raw.last_seen_day_by_version === 'object' && !Array.isArray(raw.last_seen_day_by_version)) {
    for (const [k, v] of Object.entries(raw.last_seen_day_by_version)) {
      if (k && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
        lastSeenDayByVersion[sanitizeFirestoreMapKey(k)] = v;
      }
    }
  }
  return {
    first_seen: String(raw.first_seen || new Date().toISOString()),
    last_seen: String(raw.last_seen || raw.first_seen || new Date().toISOString()),
    first_version: firstVer,
    last_version: lastVer,
    versions_sent: Array.from(new Set(versionsSent)).slice(-50),
    versions: Array.from(new Set(versionsSent)).slice(-50),
    install_events: Array.isArray(raw.install_events) ? raw.install_events : [{ version: firstVer, timestamp: String(raw.first_seen || new Date().toISOString()) }],
    os: normalizeOsBucket(raw.os),
    arch: String(raw.arch || 'other').trim().slice(0, 32) || 'other',
    client_name: sanitizeClientKey(raw.client_name || raw.client || 'unknown'),
    client_version: String(raw.client_version || 'unknown').trim().slice(0, 64) || 'unknown',
    ci: Boolean(raw.ci),
    first_run: Boolean(raw.first_run),
    has_api_key_configured: Boolean(
      raw.has_api_key_configured !== undefined ? raw.has_api_key_configured : raw.also_carries_env
    ),
    event_count: Math.max(1, Number(raw.event_count) || (versionsSent.length + (Number(raw.heartbeat_count) || 0)) || 1),
    heartbeat_count: Number(raw.heartbeat_count) || 0,
    last_heartbeat_day: typeof raw.last_heartbeat_day === 'string' ? raw.last_heartbeat_day : null,
    last_seen_day: typeof raw.last_seen_day === 'string'
      ? raw.last_seen_day
      : String(raw.last_seen || raw.first_seen || '').slice(0, 10) || null,
    last_seen_day_by_version: lastSeenDayByVersion
  };
}

/**
 * Option A rate limiter: NEVER reads X-Forwarded-For or remote socket IP.
 * Enforces per-install_id (60/min) and global safety ceiling in memory;
 * edge per-IP throttling is handled by Cloud Run / load balancer.
 */
function checkTelemetryRateLimit(installIdKey) {
  const now = Date.now();
  const key = installIdKey ? `id:${String(installIdKey).toLowerCase()}` : 'anon';

  const globalPrev = (telemetryRateBuckets.get('__global__') || []).filter((ts) => now - ts < TELEMETRY_RATE_WINDOW_MS);
  if (globalPrev.length >= TELEMETRY_GLOBAL_RATE_LIMIT_PER_MIN) {
    telemetryRateBuckets.set('__global__', globalPrev);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((TELEMETRY_RATE_WINDOW_MS - (now - globalPrev[0])) / 1000)) };
  }

  const prev = (telemetryRateBuckets.get(key) || []).filter((ts) => now - ts < TELEMETRY_RATE_WINDOW_MS);
  if (prev.length >= TELEMETRY_RATE_LIMIT_PER_MIN) {
    telemetryRateBuckets.set(key, prev);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((TELEMETRY_RATE_WINDOW_MS - (now - prev[0])) / 1000)) };
  }

  globalPrev.push(now);
  prev.push(now);
  telemetryRateBuckets.set('__global__', globalPrev);
  telemetryRateBuckets.set(key, prev);

  if (telemetryRateBuckets.size > 10000) {
    for (const [k, arr] of telemetryRateBuckets.entries()) {
      const fresh = arr.filter((ts) => now - ts < TELEMETRY_RATE_WINDOW_MS);
      if (fresh.length === 0) telemetryRateBuckets.delete(k);
    }
  }
  return { allowed: true };
}

const ALLOWED_TOP_TELEMETRY_KEYS_V1 = new Set([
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

const ALLOWED_TOP_TELEMETRY_KEYS_V2 = new Set([
  'schema',
  'install_id',
  'event',
  'version',
  'sdk_version',
  'runtime',
  'os',
  'client',
  'session',
  'has_api_key_configured',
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

  const schemaVersion = body.schema;
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    return { ok: false, error: 'Unsupported telemetry schema; expected 1 or 2.' };
  }

  const allowedTop = schemaVersion === 2 ? ALLOWED_TOP_TELEMETRY_KEYS_V2 : ALLOWED_TOP_TELEMETRY_KEYS_V1;
  for (const key of Object.keys(body)) {
    if (!allowedTop.has(key)) {
      return { ok: false, error: `Unexpected field "${key}" outside telemetry schema v${schemaVersion}.` };
    }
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
  if (!body.runtime || typeof body.runtime !== 'object' || Array.isArray(body.runtime)) {
    return { ok: false, error: 'Invalid runtime object.' };
  }
  for (const k of Object.keys(body.runtime)) {
    if (k !== 'name' && k !== 'version') {
      return { ok: false, error: `Unexpected field "runtime.${k}" in runtime.` };
    }
  }
  if (!isBoundedString(body.runtime.name, 32) || !isBoundedString(body.runtime.version, 32)) {
    return { ok: false, error: 'Invalid runtime object.' };
  }

  if (!body.os || typeof body.os !== 'object' || Array.isArray(body.os)) {
    return { ok: false, error: 'Invalid os object.' };
  }
  for (const k of Object.keys(body.os)) {
    if (k !== 'platform' && k !== 'arch') {
      return { ok: false, error: `Unexpected field "os.${k}" in os.` };
    }
  }
  if (!VALID_PLATFORMS.has(body.os.platform) || !isBoundedString(body.os.arch, 32)) {
    return { ok: false, error: 'Invalid os object.' };
  }

  if (!body.client || typeof body.client !== 'object' || Array.isArray(body.client)) {
    return { ok: false, error: 'Invalid client object.' };
  }
  for (const k of Object.keys(body.client)) {
    if (k !== 'name' && k !== 'version') {
      return { ok: false, error: `Unexpected field "client.${k}" in client.` };
    }
  }
  if (!isBoundedString(body.client.name, 64) || !isBoundedString(body.client.version, 64)) {
    return { ok: false, error: 'Invalid client object.' };
  }

  if (!body.session || typeof body.session !== 'object' || Array.isArray(body.session)) {
    return { ok: false, error: 'Invalid session object.' };
  }

  let hasApiKeyConfigured = false;
  if (schemaVersion === 1) {
    for (const k of Object.keys(body.session)) {
      if (k !== 'first_run' && k !== 'also_carries_env') {
        return { ok: false, error: `Unexpected field "session.${k}" in session.` };
      }
    }
    if (typeof body.session.first_run !== 'boolean' || typeof body.session.also_carries_env !== 'boolean') {
      return { ok: false, error: 'Invalid session object.' };
    }
    hasApiKeyConfigured = body.session.also_carries_env;
  } else {
    for (const k of Object.keys(body.session)) {
      if (k !== 'first_run') {
        return { ok: false, error: `Unexpected field "session.${k}" in session.` };
      }
    }
    if (typeof body.session.first_run !== 'boolean') {
      return { ok: false, error: 'Invalid session object.' };
    }
    if (typeof body.has_api_key_configured !== 'boolean') {
      return { ok: false, error: 'Invalid has_api_key_configured boolean.' };
    }
    hasApiKeyConfigured = body.has_api_key_configured;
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
      schema: schemaVersion,
      install_id: body.install_id.toLowerCase(),
      event: body.event,
      version: body.version.trim(),
      sdk_version: body.sdk_version.trim(),
      runtime: { name: body.runtime.name.trim(), version: body.runtime.version.trim() },
      os: { platform: body.os.platform, arch: body.os.arch.trim() },
      client: { name: sanitizeClientKey(body.client.name), version: body.client.version.trim().slice(0, 64) },
      first_run: body.session.first_run,
      has_api_key_configured: hasApiKeyConfigured,
      ci: body.ci,
      ts: new Date(Date.parse(body.ts)).toISOString()
    }
  };
}

export function computeTelemetryDocId(installId) {
  const salt = process.env.TELEMETRY_SALT || EPHEMERAL_TELEMETRY_SALT;
  return sha256Hex(`${String(installId).toLowerCase()}${salt}`);
}

/**
 * Constant-time admin bearer verification for /api/v1/telemetry/* admin endpoints.
 * Only accepts `Authorization: Bearer <TELEMETRY_ADMIN_TOKEN>`.
 * Never accepts API keys or session cookies.
 */
export function verifyTelemetryAdminBearer(req) {
  const expected = String(process.env.TELEMETRY_ADMIN_TOKEN || '').trim();
  if (!expected) {
    return { ok: false, error: 'UNAUTHORIZED', message: 'Admin bearer token required.' };
  }
  const authHeader = String(req?.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return { ok: false, error: 'UNAUTHORIZED', message: 'Admin bearer token required.' };
  }
  const supplied = authHeader.slice('Bearer '.length).trim();
  if (!supplied) {
    return { ok: false, error: 'UNAUTHORIZED', message: 'Admin bearer token required.' };
  }
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const suppliedDigest = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  if (!crypto.timingSafeEqual(expectedDigest, suppliedDigest)) {
    return { ok: false, error: 'UNAUTHORIZED', message: 'Invalid admin bearer token.' };
  }
  return { ok: true };
}

function applyPingToMarkerDoc(existingDoc, p, nowIso, todayKey, osBucket, clientKey) {
  const versionKey = sanitizeFirestoreMapKey(p.version);
  let nextDoc;
  if (!existingDoc) {
    nextDoc = {
      first_seen: nowIso,
      last_seen: nowIso,
      first_version: versionKey,
      last_version: versionKey,
      versions_sent: [],
      os: osBucket,
      arch: p.os.arch,
      client_name: clientKey,
      client_version: p.client.version,
      ci: Boolean(p.ci),
      first_run: Boolean(p.first_run),
      has_api_key_configured: Boolean(p.has_api_key_configured),
      event_count: 0,
      heartbeat_count: 0,
      last_heartbeat_day: null,
      last_seen_day: null,
      last_seen_day_by_version: {}
    };
  } else {
    const base = normalizeTelemetryInstallDoc(existingDoc);
    nextDoc = {
      ...base,
      versions_sent: [...(base.versions_sent || [])],
      versions: [...(base.versions || base.versions_sent || [])],
      install_events: [...(base.install_events || [])],
      last_seen_day_by_version: { ...(base.last_seen_day_by_version || {}) },
      last_seen: nowIso,
      last_version: versionKey,
      os: osBucket,
      arch: p.os.arch,
      client_name: clientKey,
      client_version: p.client.version,
      ci: Boolean(p.ci),
      has_api_key_configured: Boolean(p.has_api_key_configured)
    };
  }

  const vList = Array.from(new Set([...(nextDoc.versions_sent || []), versionKey]));
  const evList = [...(nextDoc.install_events || []), { version: versionKey, timestamp: nowIso, event: p.event }];
  nextDoc.versions_sent = vList;
  nextDoc.versions = vList;
  nextDoc.install_events = evList;

  nextDoc.event_count = (Number(nextDoc.event_count) || 0) + 1;

  let shouldIncrementInstall = false;
  let shouldIncrementHeartbeat = false;
  let shouldIncrementDistinct = false;
  let shouldIncrementDistinctVersion = false;

  if (nextDoc.last_seen_day !== todayKey) {
    nextDoc.last_seen_day = todayKey;
    shouldIncrementDistinct = true;
  }

  if (nextDoc.last_seen_day_by_version[versionKey] !== todayKey) {
    nextDoc.last_seen_day_by_version[versionKey] = todayKey;
    // Bound map size to 50 versions
    const verKeys = Object.keys(nextDoc.last_seen_day_by_version);
    if (verKeys.length > 50) {
      delete nextDoc.last_seen_day_by_version[verKeys[0]];
    }
    shouldIncrementDistinctVersion = true;
  }

  if (p.event === 'install') {
    if (!nextDoc.versions_sent.includes(versionKey)) {
      nextDoc.versions_sent.push(versionKey);
      if (nextDoc.versions_sent.length > 50) {
        nextDoc.versions_sent = nextDoc.versions_sent.slice(-50);
      }
      shouldIncrementInstall = true;
    }
  } else if (p.event === 'heartbeat') {
    if (nextDoc.last_heartbeat_day !== todayKey) {
      nextDoc.last_heartbeat_day = todayKey;
      nextDoc.heartbeat_count = (Number(nextDoc.heartbeat_count) || 0) + 1;
      shouldIncrementHeartbeat = true;
    }
  }

  return {
    nextDoc,
    flags: {
      shouldIncrementInstall,
      shouldIncrementHeartbeat,
      shouldIncrementDistinct,
      shouldIncrementDistinctVersion
    }
  };
}

function applyIncrementsToDailyDoc(daily, flags, p, nowIso, osBucket, archBucket, clientKey) {
  const versionKey = sanitizeFirestoreMapKey(p.version);
  daily.updated_at = nowIso;

  if (flags.shouldIncrementInstall) {
    if (p.ci) {
      daily.ci_installs += 1;
      daily.ci_by_version[versionKey] = (daily.ci_by_version[versionKey] || 0) + 1;
      daily.ci_by_os[osBucket] = (daily.ci_by_os[osBucket] || 0) + 1;
      daily.ci_by_arch[archBucket] = (daily.ci_by_arch[archBucket] || 0) + 1;
      daily.ci_by_client[clientKey] = (daily.ci_by_client[clientKey] || 0) + 1;
    } else {
      daily.installs += 1;
      daily.by_version[versionKey] = (daily.by_version[versionKey] || 0) + 1;
      daily.by_os[osBucket] = (daily.by_os[osBucket] || 0) + 1;
      daily.by_arch[archBucket] = (daily.by_arch[archBucket] || 0) + 1;
      daily.by_client[clientKey] = (daily.by_client[clientKey] || 0) + 1;
    }
  }

  if (flags.shouldIncrementHeartbeat) {
    if (p.ci) {
      daily.ci_heartbeats += 1;
      daily.ci_heartbeats_by_version[versionKey] = (daily.ci_heartbeats_by_version[versionKey] || 0) + 1;
    } else {
      daily.heartbeats += 1;
      daily.heartbeats_by_version[versionKey] = (daily.heartbeats_by_version[versionKey] || 0) + 1;
    }
  }

  if (flags.shouldIncrementDistinct) {
    if (p.ci) {
      daily.ci_distinct += 1;
    } else {
      daily.distinct += 1;
    }
  }

  if (flags.shouldIncrementDistinctVersion) {
    if (p.ci) {
      daily.ci_distinct_by_version[versionKey] = (daily.ci_distinct_by_version[versionKey] || 0) + 1;
    } else {
      daily.distinct_by_version[versionKey] = (daily.distinct_by_version[versionKey] || 0) + 1;
    }
  }
}

function encodeFirestorePingFields(pingRecord) {
  return {
    received_at: { timestampValue: pingRecord.received_at },
    ts: { timestampValue: pingRecord.ts },
    schema: { integerValue: String(pingRecord.schema) },
    install_id: { stringValue: pingRecord.install_id },
    event: { stringValue: pingRecord.event },
    version: { stringValue: pingRecord.version },
    sdk_version: { stringValue: pingRecord.sdk_version },
    runtime: {
      mapValue: {
        fields: {
          name: { stringValue: pingRecord.runtime.name },
          version: { stringValue: pingRecord.runtime.version }
        }
      }
    },
    os: {
      mapValue: {
        fields: {
          platform: { stringValue: pingRecord.os.platform },
          arch: { stringValue: pingRecord.os.arch }
        }
      }
    },
    client: {
      mapValue: {
        fields: {
          name: { stringValue: pingRecord.client.name },
          version: { stringValue: pingRecord.client.version }
        }
      }
    },
    first_run: { booleanValue: Boolean(pingRecord.first_run) },
    has_api_key_configured: { booleanValue: Boolean(pingRecord.has_api_key_configured) },
    ci: { booleanValue: Boolean(pingRecord.ci) }
  };
}

function encodeFirestoreInstallFields(doc) {
  return {
    first_seen: { timestampValue: doc.first_seen },
    last_seen: { timestampValue: doc.last_seen },
    first_version: { stringValue: doc.first_version },
    last_version: { stringValue: doc.last_version },
    versions_sent: { arrayValue: { values: (doc.versions_sent || []).map((v) => ({ stringValue: String(v) })) } },
    os: { stringValue: doc.os },
    arch: { stringValue: doc.arch },
    client_name: { stringValue: doc.client_name },
    client_version: { stringValue: doc.client_version },
    ci: { booleanValue: Boolean(doc.ci) },
    first_run: { booleanValue: Boolean(doc.first_run) },
    has_api_key_configured: { booleanValue: Boolean(doc.has_api_key_configured) },
    event_count: { integerValue: String(Number(doc.event_count) || 0) },
    heartbeat_count: { integerValue: String(Number(doc.heartbeat_count) || 0) },
    last_heartbeat_day: doc.last_heartbeat_day ? { stringValue: doc.last_heartbeat_day } : { nullValue: null },
    last_seen_day: doc.last_seen_day ? { stringValue: doc.last_seen_day } : { nullValue: null },
    last_seen_day_by_version: encodeFirestoreStringMap(doc.last_seen_day_by_version)
  };
}

function encodeFirestoreDailyFields(daily) {
  return {
    date: { stringValue: daily.date },
    installs: { integerValue: String(Number(daily.installs) || 0) },
    heartbeats: { integerValue: String(Number(daily.heartbeats) || 0) },
    distinct: { integerValue: String(Number(daily.distinct) || 0) },
    ci_installs: { integerValue: String(Number(daily.ci_installs) || 0) },
    ci_heartbeats: { integerValue: String(Number(daily.ci_heartbeats) || 0) },
    ci_distinct: { integerValue: String(Number(daily.ci_distinct) || 0) },
    by_version: encodeFirestoreIntMap(daily.by_version),
    by_os: encodeFirestoreIntMap(daily.by_os),
    by_arch: encodeFirestoreIntMap(daily.by_arch),
    by_client: encodeFirestoreIntMap(daily.by_client),
    ci_by_version: encodeFirestoreIntMap(daily.ci_by_version),
    ci_by_os: encodeFirestoreIntMap(daily.ci_by_os),
    ci_by_arch: encodeFirestoreIntMap(daily.ci_by_arch),
    ci_by_client: encodeFirestoreIntMap(daily.ci_by_client),
    heartbeats_by_version: encodeFirestoreIntMap(daily.heartbeats_by_version),
    ci_heartbeats_by_version: encodeFirestoreIntMap(daily.ci_heartbeats_by_version),
    distinct_by_version: encodeFirestoreIntMap(daily.distinct_by_version),
    ci_distinct_by_version: encodeFirestoreIntMap(daily.ci_distinct_by_version),
    updated_at: { timestampValue: daily.updated_at || new Date().toISOString() }
  };
}

function buildDailyIncrementTransforms({ flags, p, osBucket, archBucket, clientKey }) {
  const versionKey = sanitizeFirestoreMapKey(p.version);
  const incOne = (fieldPath) => ({ fieldPath, increment: { integerValue: '1' } });
  const transforms = [];

  if (flags.shouldIncrementInstall) {
    if (p.ci) {
      transforms.push(
        incOne('ci_installs'),
        incOne(firestoreFieldPath('ci_by_version', versionKey)),
        incOne(firestoreFieldPath('ci_by_os', osBucket)),
        incOne(firestoreFieldPath('ci_by_arch', archBucket)),
        incOne(firestoreFieldPath('ci_by_client', clientKey))
      );
    } else {
      transforms.push(
        incOne('installs'),
        incOne(firestoreFieldPath('by_version', versionKey)),
        incOne(firestoreFieldPath('by_os', osBucket)),
        incOne(firestoreFieldPath('by_arch', archBucket)),
        incOne(firestoreFieldPath('by_client', clientKey))
      );
    }
  }

  if (flags.shouldIncrementHeartbeat) {
    if (p.ci) {
      transforms.push(
        incOne('ci_heartbeats'),
        incOne(firestoreFieldPath('ci_heartbeats_by_version', versionKey))
      );
    } else {
      transforms.push(
        incOne('heartbeats'),
        incOne(firestoreFieldPath('heartbeats_by_version', versionKey))
      );
    }
  }

  if (flags.shouldIncrementDistinct) {
    transforms.push(incOne(p.ci ? 'ci_distinct' : 'distinct'));
  }

  if (flags.shouldIncrementDistinctVersion) {
    transforms.push(
      incOne(firestoreFieldPath(p.ci ? 'ci_distinct_by_version' : 'distinct_by_version', versionKey))
    );
  }

  transforms.push({ fieldPath: 'updated_at', setToServerValue: 'REQUEST_TIME' });
  return transforms;
}

/**
 * Transactional Firestore ingest:
 * 1. Begins a Firestore read-write transaction.
 * 2. Reads telemetry_installs/{install_id} inside the transaction for authoritative cross-instance dedupe.
 * 3. Atomically commits:
 *    - telemetry_pings/{pingId} (create-only, zero IP/ip_hash)
 *    - telemetry_installs/{install_id} (transactional marker upsert)
 *    - telemetry_daily/{YYYY-MM-DD} (atomic FieldValue.increment(1) updateTransforms; never overwrites counters)
 * Retries up to 3 times on HTTP 409 contention.
 */
async function ingestTelemetryTransactionalFirestore({
  pingId,
  pingRecord,
  installId,
  p,
  nowIso,
  todayKey,
  osBucket,
  archBucket,
  clientKey
}) {
  const pingPath = getFirestoreDocPath('telemetry_pings', pingId);
  const installPath = getFirestoreDocPath('telemetry_installs', installId);
  const dailyPath = getFirestoreDocPath('telemetry_daily', todayKey);
  if (!pingPath || !installPath || !dailyPath) return { committed: false };

  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const tx = await firestoreBeginTransaction();
    if (!tx) return { committed: false };

    try {
      const existingSnap = await firestoreGetDocument(installPath, tx);
      if (!existingSnap) {
        await firestoreRollbackTransaction(tx);
        return { committed: false };
      }

      const { nextDoc, flags } = applyPingToMarkerDoc(
        existingSnap.exists ? existingSnap.data : null,
        p,
        nowIso,
        todayKey,
        osBucket,
        clientKey
      );

      const updateTransforms = buildDailyIncrementTransforms({
        flags,
        p,
        osBucket,
        archBucket,
        clientKey
      });

      const writes = [
        {
          update: {
            name: pingPath,
            fields: encodeFirestorePingFields(pingRecord)
          },
          currentDocument: { exists: false }
        },
        {
          update: {
            name: installPath,
            fields: encodeFirestoreInstallFields(nextDoc)
          }
        },
        {
          update: {
            name: dailyPath,
            fields: {
              date: { stringValue: todayKey }
            }
          },
          updateMask: {
            fieldPaths: ['date']
          },
          updateTransforms
        }
      ];

      await firestoreCommitWrites(writes, tx);
      return { committed: true, nextDoc, flags };
    } catch (err) {
      await firestoreRollbackTransaction(tx);
      if (err && err.status === 409 && attempt < MAX_ATTEMPTS) {
        continue;
      }
      return { committed: false };
    }
  }
  return { committed: false };
}

export async function handleTelemetryPingRequest(req, body) {
  // Option A: NEVER read X-Forwarded-For or remote IP. Validate first, rate-limit by install_id.
  const preInstallId = body && typeof body === 'object' && typeof body.install_id === 'string' && UUID_V4_RE.test(body.install_id)
    ? body.install_id.toLowerCase()
    : null;
  const rate = checkTelemetryRateLimit(preInstallId);
  if (!rate.allowed) {
    return {
      status: 429,
      headers: { 'Retry-After': String(rate.retryAfterSec) },
      body: { error: 'RATE_LIMITED', message: 'Telemetry rate limit exceeded.' }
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
  const rawInstallId = p.install_id;
  const telemetrySalt = process.env.TELEMETRY_SALT || '';
  const installId = sha256Hex(`${String(rawInstallId).toLowerCase()}${telemetrySalt}`); // Hashed Doc ID (never raw install_id)
  const now = new Date();
  const nowIso = now.toISOString();
  const todayKey = getUtcDateKey(now);
  const archBucket = normalizeArchBucket(p.os.arch);
  const osBucket = normalizeOsBucket(p.os.platform);
  const clientKey = sanitizeClientKey(p.client.name);

  // 1. Raw ping event record (no IP field, no ip_hash)
  const pingId = `ping_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const pingRecord = {
    id: pingId,
    received_at: nowIso,
    ts: p.ts,
    schema: p.schema,
    install_id: installId,
    event: p.event,
    version: p.version,
    sdk_version: p.sdk_version,
    runtime: p.runtime,
    os: p.os,
    client: p.client,
    first_run: p.first_run,
    has_api_key_configured: p.has_api_key_configured,
    ci: p.ci
  };

  // 2. Transactional Firestore write with atomic FieldValue.increment() transforms when ADC is available
  let txResult = { committed: false };
  try {
    txResult = await ingestTelemetryTransactionalFirestore({
      pingId,
      pingRecord,
      installId,
      p,
      nowIso,
      todayKey,
      osBucket,
      archBucket,
      clientKey
    });
  } catch {
    // Silent non-interference: fall back to local store
  }

  // 3. Keep local durable stores in sync (authoritative result from tx if committed, else local compute)
  telemetryPingsStore.set(pingId, pingRecord);

  let nextDoc;
  let flags;
  if (txResult.committed) {
    nextDoc = txResult.nextDoc;
    flags = txResult.flags;
  } else {
    const computed = applyPingToMarkerDoc(
      telemetryInstallsStore.get(installId) || null,
      p,
      nowIso,
      todayKey,
      osBucket,
      clientKey
    );
    nextDoc = computed.nextDoc;
    flags = computed.flags;
  }
  telemetryInstallsStore.set(installId, nextDoc);

  let daily = telemetryDailyStore.get(todayKey);
  if (!daily) {
    daily = createEmptyTelemetryDailyDoc(todayKey);
    telemetryDailyStore.set(todayKey, daily);
  }
  applyIncrementsToDailyDoc(daily, flags, p, nowIso, osBucket, archBucket, clientKey);

  persistTelemetryPingsToFile();
  persistTelemetryInstallsToFile();
  persistTelemetryDailyToFile();

  return { status: 204, headers: {}, body: null };
}

/**
 * Reads telemetry_installs & telemetry_daily fresh from Firestore on EVERY stats call.
 * Never scans telemetry_pings. Never merges stale local cache keys when Firestore succeeds.
 * Falls back to local stores only when Firestore REST is unavailable (e.g. local dev).
 */
async function loadFreshRollupsForStats() {
  const [fsInstalls, fsDaily] = await Promise.all([
    firestoreListCollection('telemetry_installs', 50),
    firestoreListCollection('telemetry_daily', 20)
  ]);

  let installsMap = telemetryInstallsStore;
  let dailyMap = telemetryDailyStore;

  if (Array.isArray(fsInstalls)) {
    const freshInstalls = new Map();
    for (const rawDoc of fsInstalls) {
      const { id, data } = decodeFirestoreDoc(rawDoc);
      if (id) {
        freshInstalls.set(id, normalizeTelemetryInstallDoc(data));
      }
    }
    installsMap = freshInstalls;
    telemetryInstallsStore.clear();
    for (const [k, v] of freshInstalls.entries()) {
      telemetryInstallsStore.set(k, v);
    }
  }

  if (Array.isArray(fsDaily)) {
    const freshDaily = new Map();
    for (const rawDoc of fsDaily) {
      const { id, data } = decodeFirestoreDoc(rawDoc);
      if (/^\d{4}-\d{2}-\d{2}$/.test(id)) {
        freshDaily.set(id, normalizeTelemetryDailyDoc(id, data));
      }
    }
    dailyMap = freshDaily;
    telemetryDailyStore.clear();
    for (const [k, v] of freshDaily.entries()) {
      telemetryDailyStore.set(k, v);
    }
  }

  return { installsMap, dailyMap };
}

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Change 1 — GET /api/v1/telemetry/stats (admin-only aggregates from rollups only).
 * Reads fresh rollups from Firestore on every call. Never scans telemetry_pings.
 * Never returns an install_id or raw ping.
 * - totals.distinct_installs is window-scoped (active in the requested window).
 * - totals.distinct_installs_all_time reports the all-time total across all windows.
 * - daily[i].distinct uses real per-day distinct counters (and distinct_by_version when version-filtered).
 */
export async function handleTelemetryStatsRequest(req, searchParams) {
  const auth = verifyTelemetryAdminBearer(req);
  if (!auth.ok) {
    return {
      status: 401,
      body: { error: 'UNAUTHORIZED', message: auth.message }
    };
  }

  const rawWindow = searchParams.get('window');
  const windowParam = rawWindow === null || rawWindow === '' ? '30d' : String(rawWindow).trim();
  if (!ALLOWED_PUBLIC_USAGE_WINDOWS.includes(windowParam)) {
    return {
      status: 400,
      body: {
        error: 'INVALID_WINDOW',
        message: `Unsupported window "${windowParam}". Accepted windows: ${ALLOWED_PUBLIC_USAGE_WINDOWS.join(', ')}.`,
        accepted_windows: [...ALLOWED_PUBLIC_USAGE_WINDOWS]
      }
    };
  }

  const rawIncludeCi = searchParams.get('include_ci');
  let includeCi = false;
  if (rawIncludeCi !== null && rawIncludeCi !== '') {
    const lc = String(rawIncludeCi).trim().toLowerCase();
    if (lc === 'true') {
      includeCi = true;
    } else if (lc === 'false') {
      includeCi = false;
    } else {
      return {
        status: 400,
        body: {
          error: 'INVALID_PARAM',
          message: 'Invalid include_ci parameter; expected "true" or "false".'
        }
      };
    }
  }

  const rawVersion = searchParams.get('version');
  let versionFilter = null;
  if (rawVersion !== null && rawVersion !== '') {
    const trimmed = String(rawVersion).trim();
    if (trimmed.length > 64) {
      return {
        status: 400,
        body: {
          error: 'INVALID_PARAM',
          message: 'Invalid version parameter; max length is 64 characters.'
        }
      };
    }
    versionFilter = trimmed;
  }

  const { installsMap, dailyMap } = await loadFreshRollupsForStats();

  const now = new Date();
  const days = WINDOW_DAYS_MAP[windowParam];
  const dateKeysNewestFirst = getLastNUtcDateKeys(days, now);
  const dateKeysChronological = [...dateKeysNewestFirst].reverse();
  const windowStartDate = dateKeysChronological[0]; // YYYY-MM-DD (inclusive UTC day start)
  const windowStartMs = Date.parse(`${windowStartDate}T00:00:00.000Z`);

  // Collect all marker docs (filtered by optional version, never returning install_id)
  const allTimeMarkers = [];
  for (const doc of installsMap.values()) {
    if (!doc || typeof doc !== 'object') continue;
    if (versionFilter) {
      const hasVer =
        doc.last_version === versionFilter ||
        doc.first_version === versionFilter ||
        (Array.isArray(doc.versions_sent) && doc.versions_sent.includes(versionFilter)) ||
        Boolean(doc.last_seen_day_by_version && doc.last_seen_day_by_version[versionFilter]);
      if (!hasVer) continue;
    }
    allTimeMarkers.push(doc);
  }

  // Partition all-time and window-active markers (active in window = last_seen >= windowStartMs)
  const isMarkerActiveInWindow = (m) => {
    if (versionFilter && m.last_seen_day_by_version && m.last_seen_day_by_version[versionFilter]) {
      return m.last_seen_day_by_version[versionFilter] >= windowStartDate;
    }
    const lastSeenMs = Date.parse(m.last_seen || m.first_seen || '');
    return !Number.isNaN(lastSeenMs) && lastSeenMs >= windowStartMs;
  };

  const allTimeHeadlineMarkers = includeCi ? allTimeMarkers : allTimeMarkers.filter((d) => !d.ci);
  const windowMarkers = allTimeMarkers.filter(isMarkerActiveInWindow);
  const windowCiMarkers = windowMarkers.filter((d) => Boolean(d.ci));
  const windowNonCiMarkers = windowMarkers.filter((d) => !d.ci);
  const headlineWindowMarkers = includeCi ? windowMarkers : windowNonCiMarkers;

  let installsFirstSeenInWindow = 0;
  let firstRunCount = 0;
  let credentialsConfiguredCount = 0;
  const byVersion = {};
  const byOs = { darwin: 0, linux: 0, win32: 0, other: 0 };
  const byArch = { x64: 0, arm64: 0, other: 0 };
  const rawClientCounts = {};

  for (const m of headlineWindowMarkers) {
    const firstSeenMs = Date.parse(m.first_seen || '');
    if (!Number.isNaN(firstSeenMs) && firstSeenMs >= windowStartMs) {
      installsFirstSeenInWindow += 1;
    }
    if (m.first_run) firstRunCount += 1;
    if (m.has_api_key_configured) credentialsConfiguredCount += 1;

    const verKey = versionFilter || m.last_version || m.first_version || 'unknown';
    byVersion[verKey] = (byVersion[verKey] || 0) + 1;

    const osKey = normalizeOsBucket(m.os);
    byOs[osKey] = (byOs[osKey] || 0) + 1;

    const archKey = normalizeArchBucket(m.arch);
    byArch[archKey] = (byArch[archKey] || 0) + 1;

    const clientKey = sanitizeClientKey(m.client_name);
    rawClientCounts[clientKey] = (rawClientCounts[clientKey] || 0) + 1;
  }

  // Cap by_client at top 20 by count, remainder summed into "other_clients"
  const sortedClients = Object.entries(rawClientCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const byClient = {};
  let otherClientsSum = 0;
  for (let i = 0; i < sortedClients.length; i++) {
    const [k, v] = sortedClients[i];
    if (i < 20) {
      byClient[k] = v;
    } else {
      otherClientsSum += v;
    }
  }
  if (otherClientsSum > 0) {
    byClient.other_clients = (byClient.other_clients || 0) + otherClientsSum;
  }

  // Build daily array and heartbeats_in_window from telemetry_daily counters
  let heartbeatsInWindow = 0;
  const daily = dateKeysChronological.map((dayKey) => {
    const d = dailyMap.get(dayKey) || createEmptyTelemetryDailyDoc(dayKey);
    let installsCount = 0;
    let heartbeatsCount = 0;
    let distinctCount = 0;

    if (versionFilter) {
      const nonCiInst = Number(d.by_version?.[versionFilter]) || 0;
      const ciInst = Number(d.ci_by_version?.[versionFilter]) || 0;
      const nonCiHb = Number(d.heartbeats_by_version?.[versionFilter]) || 0;
      const ciHb = Number(d.ci_heartbeats_by_version?.[versionFilter]) || 0;
      const nonCiDist = Number(d.distinct_by_version?.[versionFilter]) || 0;
      const ciDist = Number(d.ci_distinct_by_version?.[versionFilter]) || 0;
      installsCount = includeCi ? nonCiInst + ciInst : nonCiInst;
      heartbeatsCount = includeCi ? nonCiHb + ciHb : nonCiHb;
      distinctCount = includeCi ? nonCiDist + ciDist : nonCiDist;
    } else {
      installsCount = includeCi ? (d.installs + d.ci_installs) : d.installs;
      heartbeatsCount = includeCi ? (d.heartbeats + d.ci_heartbeats) : d.heartbeats;
      distinctCount = includeCi ? (d.distinct + d.ci_distinct) : d.distinct;
    }

    heartbeatsInWindow += heartbeatsCount;
    return {
      date: dayKey,
      installs: installsCount,
      heartbeats: heartbeatsCount,
      distinct: distinctCount
    };
  });

  const headlineWindowCount = headlineWindowMarkers.length;
  const totalWindowAll = windowMarkers.length;
  const buildId = resolveBuildIdentity();

  return {
    status: 200,
    body: {
      status: 'ok',
      window: windowParam,
      window_applied: windowParam,
      generated_at: now.toISOString(),
      gateway_version: buildId.version,
      totals: {
        distinct_installs: headlineWindowCount,
        distinct_installs_all_time: allTimeHeadlineMarkers.length,
        installs_first_seen_in_window: installsFirstSeenInWindow,
        heartbeats_in_window: heartbeatsInWindow,
        ci_installs: windowCiMarkers.length,
        ci_share: totalWindowAll > 0 ? round4(windowCiMarkers.length / totalWindowAll) : 0.0,
        first_run_share: headlineWindowCount > 0 ? round4(firstRunCount / headlineWindowCount) : 0.0,
        credentials_configured_share: headlineWindowCount > 0 ? round4(credentialsConfiguredCount / headlineWindowCount) : 0.0
      },
      by_version: byVersion,
      by_os: byOs,
      by_arch: byArch,
      by_client: byClient,
      daily
    }
  };
}

/**
 * Change 4 — POST /api/v1/telemetry/retention?dry_run=1 (admin-only 90-day ping retention).
 * Deletes telemetry_pings older than 90 days in batches of <= 500 per commit.
 * Never deletes telemetry_installs or telemetry_daily.
 * Reports true Set-union eligible_count and deleted_count across local + Firestore.
 */
export async function runTelemetryRetentionSweep({ dryRun = false, retentionDays = 90 } = {}) {
  const cutoffMs = Date.now() - retentionDays * 86400 * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  // Local eligible ping IDs
  const localEligibleIds = new Set();
  for (const [pingId, rec] of telemetryPingsStore.entries()) {
    const recMs = Date.parse(rec?.received_at || rec?.ts || '');
    if (!Number.isNaN(recMs) && recMs < cutoffMs) {
      localEligibleIds.add(pingId);
    }
  }

  // Firestore eligible ping IDs -> full document resource names
  const fsEligibleById = new Map();
  const fsPings = await firestoreListCollection('telemetry_pings', 200);
  if (Array.isArray(fsPings)) {
    for (const rawDoc of fsPings) {
      const { id, name, data } = decodeFirestoreDoc(rawDoc);
      const recMs = Date.parse(data?.received_at || data?.ts || '');
      if (id && name && !Number.isNaN(recMs) && recMs < cutoffMs) {
        fsEligibleById.set(id, name);
      }
    }
  }

  const eligibleUnion = new Set([...localEligibleIds, ...fsEligibleById.keys()]);
  const eligibleCount = eligibleUnion.size;
  const deletedUnion = new Set();
  let batches = 0;

  if (!dryRun) {
    for (const pingId of localEligibleIds) {
      telemetryPingsStore.delete(pingId);
      deletedUnion.add(pingId);
    }
    if (localEligibleIds.size > 0) {
      persistTelemetryPingsToFile();
    }

    // Batched deletes (<= 500 per commit) on Firestore
    const fsEntries = Array.from(fsEligibleById.entries());
    if (fsEntries.length > 0) {
      for (let i = 0; i < fsEntries.length; i += 500) {
        const chunk = fsEntries.slice(i, i + 500);
        const writes = chunk.map(([, docName]) => ({ delete: docName }));
        await firestoreCommitWrites(writes);
        for (const [pingId] of chunk) {
          deletedUnion.add(pingId);
        }
        batches += 1;
      }
    } else if (deletedUnion.size > 0) {
      batches = Math.ceil(deletedUnion.size / 500);
    }
  }

  const deletedCount = deletedUnion.size;
  console.log(
    `[TelemetryRetention] dry_run=${dryRun} retention_days=${retentionDays} cutoff=${cutoffIso} eligible_count=${eligibleCount} deleted_count=${deletedCount} batches=${batches}`
  );

  return {
    status: 'ok',
    dry_run: Boolean(dryRun),
    retention_days: retentionDays,
    cutoff: cutoffIso,
    eligible_count: eligibleCount,
    deleted_count: deletedCount,
    batches
  };
}

export async function handleTelemetryRetentionRequest(req, searchParams) {
  const auth = verifyTelemetryAdminBearer(req);
  if (!auth.ok) {
    return {
      status: 401,
      body: { error: 'UNAUTHORIZED', message: auth.message }
    };
  }

  const rawDryRun = searchParams.get('dry_run');
  let dryRun = false;
  if (rawDryRun !== null && rawDryRun !== '') {
    const lc = String(rawDryRun).trim().toLowerCase();
    if (lc === '1' || lc === 'true') {
      dryRun = true;
    } else if (lc === '0' || lc === 'false') {
      dryRun = false;
    } else {
      return {
        status: 400,
        body: { error: 'INVALID_PARAM', message: 'Invalid dry_run parameter; expected 1, 0, true, or false.' }
      };
    }
  }

  const result = await runTelemetryRetentionSweep({ dryRun, retentionDays: 90 });
  return { status: 200, body: result };
}

/**
 * Change 4 — DELETE /api/v1/telemetry/installs/{install_id} (admin-only deletion).
 * Removes the marker doc and any associated raw pings; returns { status: "deleted", install_id, pings_removed }
 * using a true Set union of removed ping IDs across local + Firestore.
 */
export async function handleTelemetryDeleteInstallRequest(req, rawInstallId) {
  const auth = verifyTelemetryAdminBearer(req);
  if (!auth.ok) {
    return {
      status: 401,
      body: { error: 'UNAUTHORIZED', message: auth.message }
    };
  }

  const installId = String(rawInstallId || '').trim().toLowerCase();
  if (!UUID_V4_RE.test(installId)) {
    return {
      status: 400,
      body: { error: 'INVALID_PARAM', message: 'Invalid install_id; expected UUIDv4.' }
    };
  }

  // Delete marker locally
  telemetryInstallsStore.delete(installId);
  persistTelemetryInstallsToFile();

  // Delete matching local pings
  const removedPingIds = new Set();
  for (const [pingId, rec] of telemetryPingsStore.entries()) {
    if (rec && String(rec.install_id || '').toLowerCase() === installId) {
      telemetryPingsStore.delete(pingId);
      removedPingIds.add(pingId);
    }
  }
  if (removedPingIds.size > 0) {
    persistTelemetryPingsToFile();
  }

  // Delete marker + matching pings from Firestore in batches <= 500
  try {
    const deleteEntries = [];
    const installPath = getFirestoreDocPath('telemetry_installs', installId);
    if (installPath) deleteEntries.push({ pingId: null, docName: installPath });

    const fsPings = await firestoreListCollection('telemetry_pings', 200);
    if (Array.isArray(fsPings)) {
      for (const rawDoc of fsPings) {
        const { id, name, data } = decodeFirestoreDoc(rawDoc);
        if (id && name && String(data?.install_id || '').toLowerCase() === installId) {
          deleteEntries.push({ pingId: id, docName: name });
        }
      }
    }

    for (let i = 0; i < deleteEntries.length; i += 500) {
      const chunk = deleteEntries.slice(i, i + 500);
      await firestoreCommitWrites(chunk.map((item) => ({ delete: item.docName })));
      for (const item of chunk) {
        if (item.pingId) removedPingIds.add(item.pingId);
      }
    }
  } catch {
    // Non-fatal if Firestore REST is unavailable in local dev
  }

  return {
    status: 200,
    body: {
      status: 'deleted',
      install_id: installId,
      pings_removed: removedPingIds.size
    }
  };
}

function normalizeHistoricalPingRecord(pingId, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const installId = String(raw.install_id || '').trim().toLowerCase();
  if (!UUID_V4_RE.test(installId)) return null;

  const event = VALID_TELEMETRY_EVENTS.has(raw.event) ? raw.event : 'install';
  const tsRaw = raw.received_at || raw.ts || '';
  const tsMs = Date.parse(tsRaw);
  if (Number.isNaN(tsMs)) return null;
  const nowIso = new Date(tsMs).toISOString();
  const dayKey = getUtcDateKey(new Date(tsMs));

  const osPlatform =
    typeof raw.os === 'object' && raw.os !== null
      ? raw.os.platform
      : (raw.os || raw.platform || 'other');
  const osArch =
    typeof raw.os === 'object' && raw.os !== null
      ? raw.os.arch
      : (raw.arch || 'other');
  const clientName =
    typeof raw.client === 'object' && raw.client !== null
      ? raw.client.name
      : (raw.client_name || raw.client || 'unknown');
  const clientVersion =
    typeof raw.client === 'object' && raw.client !== null
      ? raw.client.version
      : (raw.client_version || 'unknown');
  const firstRun =
    typeof raw.first_run === 'boolean'
      ? raw.first_run
      : Boolean(raw.session?.first_run);
  const hasApiKeyConfigured =
    typeof raw.has_api_key_configured === 'boolean'
      ? raw.has_api_key_configured
      : Boolean(raw.session?.also_carries_env ?? raw.also_carries_env);

  return {
    pingId,
    tsMs,
    nowIso,
    dayKey,
    installId,
    osBucket: normalizeOsBucket(osPlatform),
    archBucket: normalizeArchBucket(osArch),
    clientKey: sanitizeClientKey(clientName),
    p: {
      event,
      version: String(raw.version || 'unknown').trim().slice(0, 32) || 'unknown',
      os: {
        platform: normalizeOsBucket(osPlatform),
        arch: String(osArch || 'other').trim().slice(0, 32) || 'other'
      },
      client: {
        name: sanitizeClientKey(clientName),
        version: String(clientVersion || 'unknown').trim().slice(0, 64) || 'unknown'
      },
      first_run: firstRun,
      has_api_key_configured: hasApiKeyConfigured,
      ci: Boolean(raw.ci)
    }
  };
}

/**
 * One-off idempotent backfill from telemetry_pings -> telemetry_installs + telemetry_daily.
 * Reconstructs historical Dec 1-11 (and all existing) rollups cleanly without fabricating IDs.
 * Overwrites reconstructed rollup docs in <=500-write batches so re-running never double-counts.
 */
export async function runTelemetryBackfillFromPings({ dryRun = false } = {}) {
  const pingsById = new Map();
  let source = 'local';

  // Prefer Firestore telemetry_pings when available, unioned with local store by pingId
  const fsPings = await firestoreListCollection('telemetry_pings', 200);
  if (Array.isArray(fsPings)) {
    source = 'firestore';
    for (const rawDoc of fsPings) {
      const { id, data } = decodeFirestoreDoc(rawDoc);
      if (id && data) pingsById.set(id, data);
    }
  }
  for (const [pingId, rec] of telemetryPingsStore.entries()) {
    if (pingId && rec && !pingsById.has(pingId)) {
      pingsById.set(pingId, rec);
    }
  }

  const normalized = [];
  let pingsSkipped = 0;
  for (const [pingId, raw] of pingsById.entries()) {
    const item = normalizeHistoricalPingRecord(pingId, raw);
    if (!item) {
      pingsSkipped += 1;
      continue;
    }
    normalized.push(item);
  }

  // Chronological replay ensures first_seen / first_version / dedupe flags match live ingest
  normalized.sort((a, b) => a.tsMs - b.tsMs || a.pingId.localeCompare(b.pingId));

  const rebuiltInstalls = new Map();
  const rebuiltDaily = new Map();

  for (const item of normalized) {
    const existing = rebuiltInstalls.get(item.installId) || null;
    const { nextDoc, flags } = applyPingToMarkerDoc(
      existing,
      item.p,
      item.nowIso,
      item.dayKey,
      item.osBucket,
      item.clientKey
    );
    rebuiltInstalls.set(item.installId, nextDoc);

    let daily = rebuiltDaily.get(item.dayKey);
    if (!daily) {
      daily = createEmptyTelemetryDailyDoc(item.dayKey);
      rebuiltDaily.set(item.dayKey, daily);
    }
    applyIncrementsToDailyDoc(
      daily,
      flags,
      item.p,
      item.nowIso,
      item.osBucket,
      item.archBucket,
      item.clientKey
    );
  }

  const sortedDays = Array.from(rebuiltDaily.keys()).sort();
  let batchesCommitted = 0;

  if (!dryRun) {
    // Update local rollup stores
    telemetryInstallsStore.clear();
    for (const [id, doc] of rebuiltInstalls.entries()) {
      telemetryInstallsStore.set(id, doc);
    }
    telemetryDailyStore.clear();
    for (const [dayKey, doc] of rebuiltDaily.entries()) {
      telemetryDailyStore.set(dayKey, doc);
    }
    persistTelemetryInstallsToFile();
    persistTelemetryDailyToFile();

    // Commit full reconstructed rollups to Firestore in <=500-write batches (idempotent overwrite)
    const writes = [];
    for (const [installId, doc] of rebuiltInstalls.entries()) {
      const installPath = getFirestoreDocPath('telemetry_installs', installId);
      if (installPath) {
        writes.push({
          update: {
            name: installPath,
            fields: encodeFirestoreInstallFields(doc)
          }
        });
      }
    }
    for (const [dayKey, daily] of rebuiltDaily.entries()) {
      const dailyPath = getFirestoreDocPath('telemetry_daily', dayKey);
      if (dailyPath) {
        writes.push({
          update: {
            name: dailyPath,
            fields: encodeFirestoreDailyFields(daily)
          }
        });
      }
    }

    if (writes.length > 0 && source === 'firestore') {
      for (let i = 0; i < writes.length; i += 500) {
        const chunk = writes.slice(i, i + 500);
        const committed = await firestoreCommitWrites(chunk);
        if (committed) batchesCommitted += 1;
      }
    }
  }

  console.log(
    `[TelemetryBackfill] dry_run=${dryRun} source=${source} pings_scanned=${pingsById.size} pings_skipped=${pingsSkipped} installs_rebuilt=${rebuiltInstalls.size} daily_docs_rebuilt=${rebuiltDaily.size} batches_committed=${batchesCommitted}`
  );

  return {
    status: 'ok',
    dry_run: Boolean(dryRun),
    source,
    pings_scanned: pingsById.size,
    pings_skipped: pingsSkipped,
    installs_rebuilt: rebuiltInstalls.size,
    daily_docs_rebuilt: rebuiltDaily.size,
    date_range: sortedDays.length > 0
      ? { first: sortedDays[0], last: sortedDays[sortedDays.length - 1] }
      : { first: null, last: null },
    batches_committed: batchesCommitted
  };
}

export async function handleTelemetryBackfillRequest(req, searchParams) {
  const auth = verifyTelemetryAdminBearer(req);
  if (!auth.ok) {
    return {
      status: 401,
      body: { error: 'UNAUTHORIZED', message: auth.message }
    };
  }

  const rawDryRun = searchParams.get('dry_run');
  let dryRun = false;
  if (rawDryRun !== null && rawDryRun !== '') {
    const lc = String(rawDryRun).trim().toLowerCase();
    if (lc === '1' || lc === 'true') {
      dryRun = true;
    } else if (lc === '0' || lc === 'false') {
      dryRun = false;
    } else {
      return {
        status: 400,
        body: { error: 'INVALID_PARAM', message: 'Invalid dry_run parameter; expected 1, 0, true, or false.' }
      };
    }
  }

  const result = await runTelemetryBackfillFromPings({ dryRun });
  return { status: 200, body: result };
}

let retentionScheduleTimer = null;

/**
 * Local-dev-only optional timer for 03:00 UTC retention sweep.
 * Production retention MUST be invoked by Cloud Scheduler (0 3 * * * UTC -> POST /api/v1/telemetry/retention).
 * Refuses to arm when running on Cloud Run (process.env.K_SERVICE is set).
 */
export function scheduleDailyTelemetryRetention() {
  if (process.env.K_SERVICE) return;
  if (retentionScheduleTimer) return;
  let isFirstRun = true;

  const scheduleNext = () => {
    const now = new Date();
    const nextRun = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      3, 0, 0, 0
    ));
    if (nextRun.getTime() <= now.getTime()) {
      nextRun.setUTCDate(nextRun.getUTCDate() + 1);
    }
    const delayMs = Math.max(60 * 1000, nextRun.getTime() - now.getTime());
    retentionScheduleTimer = setTimeout(async () => {
      const dryRun = isFirstRun
        ? process.env.TELEMETRY_RETENTION_DRY_RUN !== '0'
        : process.env.TELEMETRY_RETENTION_DRY_RUN === '1';
      isFirstRun = false;
      try {
        await runTelemetryRetentionSweep({ dryRun, retentionDays: 90 });
      } catch (err) {
        console.warn('[TelemetryRetention] Scheduled sweep failed:', err.message);
      }
      scheduleNext();
    }, delayMs);
    if (typeof retentionScheduleTimer.unref === 'function') {
      retentionScheduleTimer.unref();
    }
  };

  scheduleNext();
}

export function getTelemetryInstallsStore() {
  return telemetryInstallsStore;
}

export function getTelemetryDailyStore() {
  return telemetryDailyStore;
}

export function getTelemetryPingsStore() {
  return telemetryPingsStore;
}
