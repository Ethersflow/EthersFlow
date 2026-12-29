import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const COLLECTIONS = {
  accounts: 'accounts',
  apiKeys: 'api_keys',
  sandboxKeys: 'sandbox_keys',
  customPolicies: 'custom_policies',
  policyTombstones: 'policy_tombstones',
  billingEvents: 'billing_events',
  pilotLeads: 'pilot_leads',
  idempotency: 'idempotency_receipts',
  auditLogs: 'audit_logs',
  durableReceipts: 'durable_receipts',
  usageEvents: 'usage_events',
  systemHealth: '_system_health'
};

const PROBE_CACHE_TTL_MS = 60000;

let cachedDb = null;
let cachedConfig = null;
let initAttempted = false;
let initErrorCode = null;
let activeProbePromise = null;

const durableState = {
  enabled: false,
  connected: false,
  probeVerified: false,
  lastProbeAtMs: 0,
  lastProbeAt: null,
  lastProbeOk: null,
  lastVerifiedAt: null,
  lastVerifiedAtMs: 0,
  consecutiveProbeFailures: 0,
  lastTransientWarning: null,
  lastWriteFailed: false,
  hydrating: false,
  hydrated: false,
  projectId: null,
  databaseId: null,
  lastHydratedAt: null,
  lastWriteAt: null,
  lastErrorCode: null,
  lastErrorDetail: null,
  quotaCooldownUntilMs: 0,
  writesSucceeded: 0,
  writesFailed: 0,
  hydratedCounts: {
    accounts: 0,
    api_keys: 0,
    sandbox_keys: 0,
    custom_policies: 0,
    policy_tombstones: 0,
    billing_events: 0,
    pilot_leads: 0,
    idempotency_receipts: 0,
    audit_logs: 0,
    durable_receipts: 0,
    usage_events: 0
  }
};

const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
const QUOTA_CHECK_OK_TTL_MS = 30 * 1000;
const PROBE_DEGRADE_THRESHOLD = 3;
const HARD_PERSISTENCE_ERROR_CODES = new Set([
  'QUOTA_EXCEEDED',
  'PERMISSION_DENIED',
  'ADC_UNAVAILABLE',
  'DATABASE_NOT_FOUND',
  'PROBE_READBACK_MISMATCH',
  'SIMULATED_WRITE_FAILURE',
  'CONFIG_UNAVAILABLE',
  'DISABLED_BY_ENV'
]);
const STARTUP_HYDRATE_HISTORY = process.env.ETHERSFLOW_HYDRATE_HISTORY === '1';
const MAX_REPLAY_BUFFER = 500;

const pendingWriteBuffer = new Map();
let replayingNow = false;
let lastAlertState = null;
let lastAlertAt = null;
let lastRecoveryAt = null;
let replayedTotal = 0;

let activeQuotaCheckPromise = null;
let lastQuotaCheckOkMs = 0;
let quotaCooldownLoggedUntilMs = 0;

function emitPersistenceTransitionAlert(isNowHealthy, reasonCode = null, detail = null) {
  const nextState = isNowHealthy ? 'ok' : 'degraded';
  if (lastAlertState === nextState) return;
  const prevState = lastAlertState;
  lastAlertState = nextState;
  const ts = new Date().toISOString();
  if (!isNowHealthy) {
    lastAlertAt = ts;
    const suffix = detail ? ` — ${detail}` : '';
    console.error(
      `[DurableStore][ALERT] Persistence fell back to ephemeral_fallback (${reasonCode || 'DEGRADED'}) queued=${pendingWriteBuffer.size}${suffix}`
    );
  } else if (prevState === 'degraded') {
    lastRecoveryAt = ts;
    console.info(
      `[DurableStore][RECOVERY] Persistence restored to firestore durable pending_replay=${pendingWriteBuffer.size}`
    );
  }
}

function enqueuePendingWrite(collectionName, item, merge = false) {
  if (!collectionName || !item || !item.docId || !item.cleaned) return;
  if (collectionName === COLLECTIONS.systemHealth) return;
  const key = `${collectionName}:${item.docId}`;
  if (pendingWriteBuffer.has(key)) {
    pendingWriteBuffer.delete(key);
  } else if (pendingWriteBuffer.size >= MAX_REPLAY_BUFFER) {
    const oldestKey = pendingWriteBuffer.keys().next().value;
    if (oldestKey) pendingWriteBuffer.delete(oldestKey);
  }
  pendingWriteBuffer.set(key, {
    collectionName,
    docId: item.docId,
    cleaned: item.cleaned,
    digest: item.digest || sha256(JSON.stringify(item.cleaned)),
    cacheKey: item.cacheKey || key,
    merge: Boolean(merge),
    queuedAt: Date.now()
  });
}

export async function replayPendingDurableWrites() {
  if (replayingNow || pendingWriteBuffer.size === 0) return { replayed: 0, remaining: pendingWriteBuffer.size };
  if (process.env.ETHERSFLOW_SIMULATE_WRITE_FAILURE === '1') return { replayed: 0, remaining: pendingWriteBuffer.size };
  if (isInQuotaCooldown()) return { replayed: 0, remaining: pendingWriteBuffer.size };
  const db = getAdminFirestore();
  if (!db) return { replayed: 0, remaining: pendingWriteBuffer.size };

  replayingNow = true;
  let replayedNow = 0;
  try {
    const groups = new Map();
    for (const [key, entry] of pendingWriteBuffer.entries()) {
      const gKey = `${entry.collectionName}|${entry.merge ? '1' : '0'}`;
      if (!groups.has(gKey)) groups.set(gKey, { collectionName: entry.collectionName, merge: entry.merge, items: [] });
      groups.get(gKey).items.push({ key, ...entry });
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.items.length; i += 400) {
        const chunk = group.items.slice(i, i + 400);
        const batch = db.batch();
        for (const item of chunk) {
          const ref = db.collection(group.collectionName).doc(item.docId);
          batch.set(ref, item.cleaned, { merge: Boolean(group.merge) });
        }
        await withTimeout(batch.commit(), 5000, 'FIRESTORE_REPLAY_TIMEOUT');
        for (const item of chunk) {
          pendingWriteBuffer.delete(item.key);
          docDigestCache.set(item.cacheKey, item.digest);
          replayedNow++;
          replayedTotal++;
          durableState.writesSucceeded++;
        }
      }
    }
    if (replayedNow > 0) {
      durableState.lastWriteAt = new Date().toISOString();
      console.info(`[DurableStore][RECOVERY] Replayed ${replayedNow} buffered write(s) (${pendingWriteBuffer.size} remaining).`);
    }
    return { replayed: replayedNow, remaining: pendingWriteBuffer.size };
  } catch (err) {
    const wasInCooldown = isInQuotaCooldown();
    const errCode = classifyErrorCode(err);
    if (!(wasInCooldown && errCode === 'TIMEOUT')) {
      const code = recordFirestoreError(err);
      emitPersistenceTransitionAlert(false, code, durableState.lastErrorDetail);
    }
    return { replayed: replayedNow, remaining: pendingWriteBuffer.size };
  } finally {
    replayingNow = false;
  }
}

function sanitizeErrorDetail(err) {
  const raw = String(err?.message ?? err ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  return raw.slice(0, 220);
}

function isInQuotaCooldown(now = Date.now()) {
  return durableState.quotaCooldownUntilMs > now;
}

function recordFirestoreError(err) {
  const code = classifyErrorCode(err);
  if (code === 'TIMEOUT' && isInQuotaCooldown() && durableState.lastErrorCode === 'QUOTA_EXCEEDED') {
    return durableState.lastErrorCode;
  }
  durableState.lastErrorCode = code;
  durableState.lastErrorDetail = sanitizeErrorDetail(err);
  if (code === 'QUOTA_EXCEEDED') {
    durableState.quotaCooldownUntilMs = Date.now() + QUOTA_COOLDOWN_MS;
    durableState.connected = false;
    durableState.probeVerified = false;
  } else if (code === 'PERMISSION_DENIED' || code === 'ADC_UNAVAILABLE' || code === 'DATABASE_NOT_FOUND') {
    durableState.connected = false;
    durableState.probeVerified = false;
  }
  return code;
}

// Track last-written SHA-256 per collection:docId to avoid redundant Firestore writes
const docDigestCache = new Map();
let activeHydrationPromise = null;
let lastHydrationHooks = null;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function safeDocId(raw) {
  const s = String(raw || '').trim();
  if (!s) return sha256(String(Date.now()));
  const cleaned = s.replace(/[^a-zA-Z0-9_.:@-]/g, '_');
  if (cleaned.length <= 180 && !cleaned.startsWith('__') && !cleaned.endsWith('__')) {
    return cleaned;
  }
  return `doc_${sha256(s).slice(0, 32)}`;
}

function sanitizeForFirestore(value, depth = 0) {
  if (depth > 12) return null;
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const cleaned = sanitizeForFirestore(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!k || v === undefined) continue;
      const cleaned = sanitizeForFirestore(v, depth + 1);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return String(value);
}

function classifyErrorCode(err) {
  const numCode = Number(err?.code);
  const httpStatus = Number(err?.status ?? err?.response?.status);
  const raw = String(err?.code ?? err?.message ?? 'UNKNOWN_ERROR');
  const msg = String(err?.message ?? '');
  const combined = `${raw} ${msg}`;
  if (httpStatus === 429 || numCode === 8 || combined.includes('RESOURCE_EXHAUSTED') || raw === '8' || combined.toLowerCase().includes('quota')) {
    return 'QUOTA_EXCEEDED';
  }
  if (httpStatus === 403 || numCode === 7 || combined.includes('PERMISSION_DENIED') || raw === '7') {
    return 'PERMISSION_DENIED';
  }
  if (httpStatus === 401 || numCode === 16 || combined.includes('UNAUTHENTICATED') || raw === '16' || combined.includes('Could not load the default credentials')) {
    return 'ADC_UNAVAILABLE';
  }
  if (httpStatus === 404 || numCode === 5 || combined.includes('NOT_FOUND') || raw === '5') {
    return 'DATABASE_NOT_FOUND';
  }
  if (combined.includes('DEADLINE_EXCEEDED') || combined.includes('TIMEOUT') || raw === '4' || numCode === 4) {
    return 'TIMEOUT';
  }
  return 'FIRESTORE_ERROR';
}

function loadFirebaseAppletConfig() {
  if (cachedConfig !== null) return cachedConfig;
  try {
    const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const projectId = String(parsed?.projectId || '').trim();
      const databaseId = String(parsed?.firestoreDatabaseId || '(default)').trim() || '(default)';
      if (
        projectId &&
        projectId !== 'remixed-project-id' &&
        databaseId !== 'remixed-firestore-database-id'
      ) {
        cachedConfig = { projectId, databaseId };
        return cachedConfig;
      }
    }
  } catch {
    // Fall through
  }
  cachedConfig = false;
  return cachedConfig;
}

export function getAdminFirestore() {
  if (
    process.env.ETHERSFLOW_DISABLE_FIRESTORE === '1' ||
    process.env.ETHERSFLOW_DISABLE_FIRESTORE_REST === '1'
  ) {
    durableState.enabled = false;
    durableState.lastErrorCode = 'DISABLED_BY_ENV';
    return null;
  }
  if (cachedDb) return cachedDb;
  if (initAttempted) return null;
  initAttempted = true;

  const cfg = loadFirebaseAppletConfig();
  if (!cfg) {
    initErrorCode = 'CONFIG_UNAVAILABLE';
    durableState.lastErrorCode = initErrorCode;
    return null;
  }

  durableState.enabled = true;
  durableState.projectId = cfg.projectId;
  durableState.databaseId = cfg.databaseId;

  try {
    const app = getApps().length
      ? getApp()
      : initializeApp({ projectId: cfg.projectId });
    const db =
      cfg.databaseId && cfg.databaseId !== '(default)'
        ? getFirestore(app, cfg.databaseId)
        : getFirestore(app);
    try {
      // preferRest avoids long gRPC backoff masking RESOURCE_EXHAUSTED / PERMISSION_DENIED as TIMEOUT
      db.settings({ ignoreUndefinedProperties: true, preferRest: true });
    } catch {
      // Ignore if settings were already applied on this Firestore instance
    }
    cachedDb = db;
    return cachedDb;
  } catch (err) {
    initErrorCode = classifyErrorCode(err);
    durableState.lastErrorCode = initErrorCode;
    console.warn(`[DurableStore] Firebase Admin init failed (${initErrorCode}):`, err?.message || err);
    return null;
  }
}

function withTimeout(promise, ms, label = 'TIMEOUT') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(label);
      e.code = 'TIMEOUT';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function fetchWithAbort(url, options = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// @google-cloud/firestore silently retries HTTP 429 RESOURCE_EXHAUSTED with exponential
// backoff inside batch.commit()/ref.set(), so our timeout kills it as TIMEOUT instead of
// surfacing QUOTA_EXCEEDED. This fast single-shot REST check detects real 429/403 in ~60 ms
// so the quota cooldown circuit breaker activates immediately without stalling traffic.
async function detectQuotaExceededViaRest() {
  if (isInQuotaCooldown()) return null;
  const now = Date.now();
  if (lastQuotaCheckOkMs > 0 && (now - lastQuotaCheckOkMs) < QUOTA_CHECK_OK_TTL_MS) {
    return null;
  }
  if (!durableState.projectId || !durableState.databaseId) return null;
  if (activeQuotaCheckPromise) return activeQuotaCheckPromise;

  activeQuotaCheckPromise = (async () => {
    try {
      const tokenRes = await fetchWithAbort(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' } },
        1200
      );
      if (!tokenRes.ok) return null;
      const tokenJson = await tokenRes.json().catch(() => null);
      const accessToken = tokenJson?.access_token;
      if (!accessToken) return null;

      const dbId = encodeURIComponent(durableState.databaseId);
      const projId = encodeURIComponent(durableState.projectId);
      const url = `https://firestore.googleapis.com/v1/projects/${projId}/databases/${dbId}/documents/${COLLECTIONS.systemHealth}/persistence_probe?updateMask.fieldPaths=quota_check_at`;
      const patchRes = await fetchWithAbort(
        url,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            fields: {
              quota_check_at: { stringValue: new Date().toISOString() }
            }
          })
        },
        1500
      );

      if (patchRes.ok) {
        lastQuotaCheckOkMs = Date.now();
        return null;
      }

      const bodyText = await patchRes.text().catch(() => '');
      let parsedMsg = bodyText;
      let parsedStatus = '';
      try {
        const parsed = JSON.parse(bodyText);
        parsedMsg = parsed?.error?.message || bodyText;
        parsedStatus = parsed?.error?.status || '';
      } catch {
        // Keep raw body text
      }

      if (
        patchRes.status === 429 ||
        parsedStatus === 'RESOURCE_EXHAUSTED' ||
        String(parsedMsg).toLowerCase().includes('quota')
      ) {
        const err = new Error(`RESOURCE_EXHAUSTED: ${parsedMsg}`);
        err.code = 8;
        err.status = 429;
        return err;
      }
      if (patchRes.status === 403 || parsedStatus === 'PERMISSION_DENIED') {
        const err = new Error(`PERMISSION_DENIED: ${parsedMsg}`);
        err.code = 7;
        err.status = 403;
        return err;
      }
      return null;
    } catch {
      return null;
    } finally {
      activeQuotaCheckPromise = null;
    }
  })();

  return activeQuotaCheckPromise;
}

function logFirestoreWriteFailure(collectionName, code) {
  if (code === 'QUOTA_EXCEEDED') {
    if (quotaCooldownLoggedUntilMs !== durableState.quotaCooldownUntilMs) {
      quotaCooldownLoggedUntilMs = durableState.quotaCooldownUntilMs;
      const detail = durableState.lastErrorDetail ? ` — ${durableState.lastErrorDetail}` : '';
      console.warn(
        `[DurableStore] Write paused on ${collectionName} (${code}) for ${Math.round(QUOTA_COOLDOWN_MS / 60000)}m${detail}`
      );
    }
    return;
  }
  console.warn(`[DurableStore] Write failed on ${collectionName} (${code})`);
}

async function writeChangedDocs(collectionName, entries, { merge = false } = {}) {
  const buildPendingItems = () => {
    const list = [];
    for (const { docId, data } of (Array.isArray(entries) ? entries : [])) {
      if (!docId || !data || typeof data !== 'object') continue;
      const cleaned = sanitizeForFirestore(data);
      const digest = sha256(JSON.stringify(cleaned));
      const cacheKey = `${collectionName}:${docId}`;
      if (docDigestCache.get(cacheKey) === digest) continue;
      list.push({ docId, cleaned, digest, cacheKey });
    }
    return list;
  };
  if (process.env.ETHERSFLOW_SIMULATE_WRITE_FAILURE === '1') {
    const queuedItems = buildPendingItems();
    for (const item of queuedItems) enqueuePendingWrite(collectionName, item, merge);
    durableState.lastErrorCode = 'SIMULATED_WRITE_FAILURE';
    durableState.lastWriteFailed = true;
    durableState.probeVerified = false;
    durableState.connected = false;
    durableState.writesFailed += Math.max(1, queuedItems.length || (Array.isArray(entries) ? entries.length : 1));
    emitPersistenceTransitionAlert(false, 'SIMULATED_WRITE_FAILURE');
    return false;
  }
  if (isInQuotaCooldown()) {
    const queuedItems = buildPendingItems();
    for (const item of queuedItems) enqueuePendingWrite(collectionName, item, merge);
    durableState.lastWriteFailed = true;
    durableState.writesFailed += Math.max(1, queuedItems.length || (Array.isArray(entries) ? entries.length : 1));
    emitPersistenceTransitionAlert(false, durableState.lastErrorCode || 'QUOTA_EXCEEDED', durableState.lastErrorDetail);
    return false;
  }
  const db = getAdminFirestore();
  if (!db) {
    const queuedItems = buildPendingItems();
    for (const item of queuedItems) enqueuePendingWrite(collectionName, item, merge);
    durableState.lastWriteFailed = true;
    durableState.probeVerified = false;
    durableState.connected = false;
    emitPersistenceTransitionAlert(false, durableState.lastErrorCode || 'FIRESTORE_UNAVAILABLE');
    return false;
  }
  const pending = buildPendingItems();
  if (pending.length === 0) return true;

  try {
    // Commit in batches of up to 400 writes
    for (let i = 0; i < pending.length; i += 400) {
      const chunk = pending.slice(i, i + 400);
      const batch = db.batch();
      for (const item of chunk) {
        const ref = db.collection(collectionName).doc(item.docId);
        batch.set(ref, item.cleaned, { merge: Boolean(merge) });
      }
      await withTimeout(batch.commit(), 8000, 'FIRESTORE_WRITE_TIMEOUT');
      for (const item of chunk) {
        docDigestCache.set(item.cacheKey, item.digest);
        pendingWriteBuffer.delete(item.cacheKey);
      }
    }
    const okIso = new Date().toISOString();
    durableState.connected = true;
    durableState.lastWriteFailed = false;
    durableState.lastWriteAt = okIso;
    durableState.lastVerifiedAt = okIso;
    durableState.lastVerifiedAtMs = Date.now();
    durableState.consecutiveProbeFailures = 0;
    durableState.lastTransientWarning = null;
    durableState.lastErrorCode = null;
    durableState.lastErrorDetail = null;
    durableState.quotaCooldownUntilMs = 0;
    durableState.writesSucceeded += pending.length;
    if (durableState.probeVerified) {
      emitPersistenceTransitionAlert(true);
    }
    if (pendingWriteBuffer.size > 0 && !replayingNow) {
      void replayPendingDurableWrites();
    }
    return true;
  } catch (err) {
    let effectiveErr = err;
    const initialCode = classifyErrorCode(err);
    if (initialCode === 'TIMEOUT') {
      const restErr = await detectQuotaExceededViaRest();
      if (restErr) effectiveErr = restErr;
    }
    const wasInCooldown = isInQuotaCooldown();
    const effectiveCode = classifyErrorCode(effectiveErr);
    const isHardFailure = HARD_PERSISTENCE_ERROR_CODES.has(effectiveCode);
    for (const item of pending) enqueuePendingWrite(collectionName, item, merge);
    durableState.writesFailed += pending.length;
    if (wasInCooldown && effectiveCode === 'TIMEOUT') {
      durableState.lastWriteFailed = true;
      durableState.probeVerified = false;
      emitPersistenceTransitionAlert(false, durableState.lastErrorCode || 'QUOTA_EXCEEDED', durableState.lastErrorDetail);
      return false;
    }
    durableState.consecutiveProbeFailures += 1;
    durableState.lastProbeOk = false;
    durableState.lastTransientWarning = `${effectiveCode}: ${sanitizeErrorDetail(effectiveErr) || 'write failed'}`;
    const shouldDegrade = isHardFailure || !durableState.lastVerifiedAt || durableState.consecutiveProbeFailures >= PROBE_DEGRADE_THRESHOLD;
    if (shouldDegrade) {
      durableState.lastWriteFailed = true;
      durableState.probeVerified = false;
      const code = recordFirestoreError(effectiveErr);
      logFirestoreWriteFailure(collectionName, code);
      emitPersistenceTransitionAlert(false, code, durableState.lastErrorDetail);
    } else {
      console.warn(`[DurableStore] Transient write warning on ${collectionName} (${effectiveCode}, ${durableState.consecutiveProbeFailures}/${PROBE_DEGRADE_THRESHOLD}): ${durableState.lastTransientWarning}`);
    }
    return false;
  }
}

export async function probeDurableStore({ force = false } = {}) {
  if (process.env.ETHERSFLOW_SIMULATE_WRITE_FAILURE === '1') {
    durableState.connected = false;
    durableState.probeVerified = false;
    durableState.lastWriteFailed = true;
    durableState.lastErrorCode = 'SIMULATED_WRITE_FAILURE';
    durableState.lastProbeAtMs = Date.now();
    durableState.lastProbeAt = new Date(durableState.lastProbeAtMs).toISOString();
    return getDurableStoreStatus();
  }
  const now = Date.now();
  if (!force && isInQuotaCooldown(now)) {
    return getDurableStoreStatus();
  }
  if (!force && durableState.lastProbeAtMs > 0 && (now - durableState.lastProbeAtMs) < PROBE_CACHE_TTL_MS && durableState.lastProbeOk === true && !durableState.lastWriteFailed) {
    return getDurableStoreStatus();
  }
  if (activeProbePromise) return activeProbePromise;

  activeProbePromise = (async () => {
    const db = getAdminFirestore();
    const probeTime = Date.now();
    durableState.lastProbeAtMs = probeTime;
    durableState.lastProbeAt = new Date(probeTime).toISOString();
    if (!db) {
      durableState.connected = false;
      durableState.probeVerified = false;
      durableState.lastProbeOk = false;
      return getDurableStoreStatus();
    }
    try {
      const nonce = crypto.randomBytes(12).toString('hex');
      const ref = db.collection(COLLECTIONS.systemHealth).doc('persistence_probe');
      await withTimeout(
        ref.set({
          probe_nonce: nonce,
          probed_at: durableState.lastProbeAt,
          revision: process.env.K_REVISION || 'local',
          database_id: durableState.databaseId || null
        }, { merge: true }),
        7000,
        'FIRESTORE_PROBE_WRITE_TIMEOUT'
      );
      const snap = await withTimeout(ref.get(), 7000, 'FIRESTORE_PROBE_READ_TIMEOUT');
      const readNonce = snap.exists ? snap.data()?.probe_nonce : null;
      if (readNonce === nonce) {
        const okIso = new Date().toISOString();
        durableState.connected = true;
        durableState.probeVerified = true;
        durableState.lastProbeOk = true;
        durableState.lastVerifiedAt = okIso;
        durableState.lastVerifiedAtMs = Date.now();
        durableState.consecutiveProbeFailures = 0;
        durableState.lastTransientWarning = null;
        durableState.lastWriteFailed = false;
        durableState.lastErrorCode = null;
        durableState.lastErrorDetail = null;
        durableState.quotaCooldownUntilMs = 0;
        emitPersistenceTransitionAlert(true);
        if (pendingWriteBuffer.size > 0 && !replayingNow) {
          void replayPendingDurableWrites();
        }
        if (!durableState.lastHydratedAt && !durableState.hydrating && lastHydrationHooks) {
          activeHydrationPromise = null;
          void hydrateDurableStores(lastHydrationHooks);
        }
      } else {
        durableState.connected = false;
        durableState.probeVerified = false;
        durableState.lastProbeOk = false;
        durableState.consecutiveProbeFailures += 1;
        durableState.lastWriteFailed = true;
        durableState.lastErrorCode = 'PROBE_READBACK_MISMATCH';
        emitPersistenceTransitionAlert(false, 'PROBE_READBACK_MISMATCH');
      }
    } catch (err) {
      let effectiveErr = err;
      if (classifyErrorCode(err) === 'TIMEOUT') {
        const restErr = await detectQuotaExceededViaRest();
        if (restErr) effectiveErr = restErr;
      }
      const wasInCooldown = isInQuotaCooldown();
      const effectiveCode = classifyErrorCode(effectiveErr);
      const isHardFailure = HARD_PERSISTENCE_ERROR_CODES.has(effectiveCode);
      durableState.lastProbeOk = false;
      durableState.consecutiveProbeFailures += 1;
      durableState.lastTransientWarning = `${effectiveCode}: ${sanitizeErrorDetail(effectiveErr) || 'probe failed'}`;
      if (wasInCooldown && effectiveCode === 'TIMEOUT') {
        durableState.connected = false;
        durableState.probeVerified = false;
        durableState.lastWriteFailed = true;
      } else if (isHardFailure || !durableState.lastVerifiedAt || durableState.consecutiveProbeFailures >= PROBE_DEGRADE_THRESHOLD) {
        durableState.connected = false;
        durableState.probeVerified = false;
        durableState.lastWriteFailed = true;
        const code = recordFirestoreError(effectiveErr);
        if (code === 'QUOTA_EXCEEDED') {
          logFirestoreWriteFailure(COLLECTIONS.systemHealth, code);
        } else {
          console.warn(`[DurableStore] Probe failed (${code}, ${durableState.consecutiveProbeFailures}/${PROBE_DEGRADE_THRESHOLD}): ${durableState.lastErrorDetail || 'unknown'}`);
        }
        emitPersistenceTransitionAlert(false, code, durableState.lastErrorDetail);
      } else {
        console.warn(`[DurableStore] Transient probe warning (${effectiveCode}, ${durableState.consecutiveProbeFailures}/${PROBE_DEGRADE_THRESHOLD}): ${durableState.lastTransientWarning}`);
      }
    } finally {
      activeProbePromise = null;
    }
    return getDurableStoreStatus();
  })();

  return activeProbePromise;
}

export async function deleteDurableDoc(collectionName, rawDocId) {
  if (isInQuotaCooldown()) return false;
  const db = getAdminFirestore();
  if (!db || !rawDocId) return false;
  const docId = safeDocId(rawDocId);
  try {
    await withTimeout(db.collection(collectionName).doc(docId).delete(), 4000, 'FIRESTORE_DELETE_TIMEOUT');
    docDigestCache.delete(`${collectionName}:${docId}`);
    durableState.lastWriteAt = new Date().toISOString();
    return true;
  } catch (err) {
    let effectiveErr = err;
    if (classifyErrorCode(err) === 'TIMEOUT') {
      const restErr = await detectQuotaExceededViaRest();
      if (restErr) effectiveErr = restErr;
    }
    const wasInCooldown = isInQuotaCooldown();
    const effectiveCode = classifyErrorCode(effectiveErr);
    if (!(wasInCooldown && effectiveCode === 'TIMEOUT')) {
      const code = recordFirestoreError(effectiveErr);
      if (code === 'QUOTA_EXCEEDED') {
        logFirestoreWriteFailure(collectionName, code);
      }
    }
    return false;
  }
}

// ============================================================================
// STARTUP HYDRATION (Cloud Run deploy / cold-start durability)
// ============================================================================
export function hydrateDurableStores(hooks) {
  if (hooks) lastHydrationHooks = hooks;
  if (activeHydrationPromise) return activeHydrationPromise;

  activeHydrationPromise = (async () => {
    const db = getAdminFirestore();
    if (!db) {
      durableState.hydrated = true;
      durableState.connected = false;
      return getDurableStoreStatus();
    }

    durableState.hydrating = true;
    try {
      const emptySnap = { forEach: () => {} };
      const [
        accountsSnap,
        apiKeysSnap,
        sandboxKeysSnap,
        policiesSnap,
        tombstonesSnap,
        billingSnap,
        leadsSnap,
        idemSnap,
        auditLogsSnap,
        receiptsSnap,
        usageEventsSnap
      ] = await withTimeout(
        Promise.all([
          db.collection(COLLECTIONS.accounts).limit(500).get(),
          db.collection(COLLECTIONS.apiKeys).limit(500).get(),
          db.collection(COLLECTIONS.sandboxKeys).limit(500).get(),
          db.collection(COLLECTIONS.customPolicies).limit(500).get(),
          db.collection(COLLECTIONS.policyTombstones).limit(500).get(),
          db.collection(COLLECTIONS.billingEvents).limit(500).get(),
          db.collection(COLLECTIONS.pilotLeads).limit(500).get(),
          // Historical collections are fetched on demand (via lookup* helpers) unless explicitly enabled,
          // preventing ~8,500+ read units per Cloud Run cold start.
          STARTUP_HYDRATE_HISTORY ? db.collection(COLLECTIONS.idempotency).limit(200).get() : Promise.resolve(emptySnap),
          STARTUP_HYDRATE_HISTORY ? db.collection(COLLECTIONS.auditLogs).limit(200).get() : Promise.resolve(emptySnap),
          STARTUP_HYDRATE_HISTORY ? db.collection(COLLECTIONS.durableReceipts).limit(200).get() : Promise.resolve(emptySnap),
          STARTUP_HYDRATE_HISTORY ? db.collection(COLLECTIONS.usageEvents).limit(200).get() : Promise.resolve(emptySnap)
        ]),
        12000,
        'FIRESTORE_HYDRATE_TIMEOUT'
      );

      const accounts = [];
      accountsSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          accounts.push(data);
          docDigestCache.set(`${COLLECTIONS.accounts}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const apiKeys = [];
      apiKeysSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          apiKeys.push({ docId: doc.id, data });
          docDigestCache.set(`${COLLECTIONS.apiKeys}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const sandboxKeys = [];
      sandboxKeysSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          sandboxKeys.push({ docId: doc.id, data });
          docDigestCache.set(`${COLLECTIONS.sandboxKeys}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const customPolicies = [];
      policiesSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          customPolicies.push({ docId: doc.id, data });
          docDigestCache.set(`${COLLECTIONS.customPolicies}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const policyTombstones = [];
      tombstonesSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          policyTombstones.push({ docId: doc.id, data });
          docDigestCache.set(`${COLLECTIONS.policyTombstones}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const billingEvents = [];
      billingSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          billingEvents.push(data);
          docDigestCache.set(`${COLLECTIONS.billingEvents}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const pilotLeads = [];
      leadsSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          pilotLeads.push(data);
          docDigestCache.set(`${COLLECTIONS.pilotLeads}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const nowMs = Date.now();
      const idempotencyRecords = [];
      idemSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object') {
          if (data.expires_at && nowMs > Number(data.expires_at)) return;
          idempotencyRecords.push({ docId: doc.id, data });
          docDigestCache.set(`${COLLECTIONS.idempotency}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const auditLogs = [];
      auditLogsSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object' && data.id) {
          auditLogs.push(data);
          docDigestCache.set(`${COLLECTIONS.auditLogs}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const durableReceipts = [];
      receiptsSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object' && data._req_id && data.receipt) {
          durableReceipts.push({ reqId: data._req_id, accountId: data._account_id || null, receipt: data.receipt });
          docDigestCache.set(`${COLLECTIONS.durableReceipts}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      const usageEvents = [];
      usageEventsSnap.forEach((doc) => {
        const data = doc.data();
        if (data && typeof data === 'object' && data.request_id) {
          usageEvents.push(data);
          docDigestCache.set(`${COLLECTIONS.usageEvents}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        }
      });

      if (typeof hooks?.onHydrated === 'function') {
        hooks.onHydrated({
          accounts,
          apiKeys,
          sandboxKeys,
          customPolicies,
          policyTombstones,
          billingEvents,
          pilotLeads,
          idempotencyRecords,
          auditLogs,
          durableReceipts,
          usageEvents
        });
      }

      durableState.connected = true;
      durableState.hydrated = true;
      durableState.hydrating = false;
      durableState.lastHydratedAt = new Date().toISOString();
      durableState.hydratedCounts = {
        accounts: accounts.length,
        api_keys: apiKeys.length,
        sandbox_keys: sandboxKeys.length,
        custom_policies: customPolicies.length,
        policy_tombstones: policyTombstones.length,
        billing_events: billingEvents.length,
        pilot_leads: pilotLeads.length,
        idempotency_receipts: idempotencyRecords.length,
        audit_logs: auditLogs.length,
        durable_receipts: durableReceipts.length,
        usage_events: usageEvents.length
      };

      console.log(
        `[DurableStore] Hydrated from Firestore (${durableState.projectId}/${durableState.databaseId}): ` +
        `${accounts.length} accounts, ${apiKeys.length} live keys, ${sandboxKeys.length} sandbox keys, ` +
        `${customPolicies.length} custom policies, ${billingEvents.length} billing events, ${pilotLeads.length} leads` +
        (STARTUP_HYDRATE_HISTORY ? `, ${idempotencyRecords.length} idempotency receipts, ${auditLogs.length} audit logs, ${usageEvents.length} usage events.` : ' (history loaded on demand).')
      );
      await probeDurableStore({ force: false });
    } catch (err) {
      const wasInCooldown = isInQuotaCooldown();
      const errCode = classifyErrorCode(err);
      const code = (wasInCooldown && errCode === 'TIMEOUT') ? (durableState.lastErrorCode || errCode) : recordFirestoreError(err);
      durableState.connected = false;
      durableState.probeVerified = false;
      durableState.hydrated = true;
      durableState.hydrating = false;
      if (code === 'TIMEOUT') {
        activeHydrationPromise = null;
        setTimeout(() => {
          if (!durableState.lastHydratedAt && !durableState.hydrating) {
            void hydrateDurableStores(hooks);
          }
        }, 15000).unref();
      }
      console.warn(`[DurableStore] Firestore hydration unavailable (${code}); running on local ephemeral fallback.`);
    }
    return getDurableStoreStatus();
  })();

  return activeHydrationPromise;
}

export async function ensureDurableStoreReady() {
  if (durableState.hydrated) return;
  if (activeHydrationPromise) {
    try {
      await withTimeout(activeHydrationPromise, 3500, 'HYDRATE_WAIT_TIMEOUT');
    } catch {
      // Proceed without blocking incoming HTTP traffic indefinitely
    }
  }
}

// ============================================================================
// WRITE-THROUGH SYNC HELPERS (Fire-and-forget safe + awaitable)
// ============================================================================
export function syncAccountsToFirestore(accountsIterable) {
  const entries = [];
  for (const acct of accountsIterable || []) {
    if (!acct || !acct.userId) continue;
    entries.push({ docId: safeDocId(acct.userId), data: acct });
  }
  return writeChangedDocs(COLLECTIONS.accounts, entries);
}

export function syncApiKeysToFirestore(apiKeysMap) {
  const entries = [];
  if (apiKeysMap && typeof apiKeysMap.entries === 'function') {
    for (const [keyHash, rec] of apiKeysMap.entries()) {
      if (!keyHash || !rec || !rec.id) continue;
      // Unified single-source-of-truth doc ID: api_keys/{keyId} (aligned with gateway_v050 metering)
      // Never persist plaintext key
      const copy = { ...rec, key_hash: keyHash };
      delete copy.key;
      entries.push({ docId: safeDocId(rec.id), data: copy });
    }
  }
  return writeChangedDocs(COLLECTIONS.apiKeys, entries, { merge: true });
}

export function syncSandboxKeysToFirestore(sandboxKeysMap) {
  const entries = [];
  if (sandboxKeysMap && typeof sandboxKeysMap.entries === 'function') {
    for (const [keyHash, rec] of sandboxKeysMap.entries()) {
      if (!keyHash || !rec) continue;
      const copy = { ...rec, key_hash: keyHash };
      delete copy.key;
      entries.push({ docId: safeDocId(keyHash), data: copy });
    }
  }
  return writeChangedDocs(COLLECTIONS.sandboxKeys, entries);
}

export function syncCustomPoliciesToFirestore(customPoliciesMap) {
  const entries = [];
  if (customPoliciesMap && typeof customPoliciesMap.entries === 'function') {
    for (const [ownerKey, list] of customPoliciesMap.entries()) {
      if (!ownerKey || !Array.isArray(list)) continue;
      for (const pol of list) {
        if (!pol || !pol.id) continue;
        const docId = safeDocId(`${ownerKey}::${pol.id}`);
        entries.push({
          docId,
          data: {
            ...pol,
            _owner_key: ownerKey
          }
        });
      }
    }
  }
  return writeChangedDocs(COLLECTIONS.customPolicies, entries);
}

export function deleteCustomPolicyFromFirestore(ownerKey, policyId) {
  if (!ownerKey || !policyId) return Promise.resolve(false);
  return deleteDurableDoc(COLLECTIONS.customPolicies, `${ownerKey}::${policyId}`);
}

export function syncPolicyTombstonesToFirestore(tombstonesMap) {
  const entries = [];
  if (tombstonesMap && typeof tombstonesMap.entries === 'function') {
    for (const [tombstoneKey, rec] of tombstonesMap.entries()) {
      if (!tombstoneKey || !rec || typeof rec !== 'object') continue;
      entries.push({
        docId: safeDocId(tombstoneKey),
        data: { ...rec, _tombstone_key: tombstoneKey }
      });
    }
  }
  return writeChangedDocs(COLLECTIONS.policyTombstones, entries);
}

export function syncBillingEventsToFirestore(eventsIterable) {
  const entries = [];
  for (const ev of eventsIterable || []) {
    if (!ev || !ev.id) continue;
    entries.push({ docId: safeDocId(ev.id), data: ev });
  }
  return writeChangedDocs(COLLECTIONS.billingEvents, entries);
}

export function syncPilotLeadToFirestore(leadRecord) {
  if (!leadRecord || !leadRecord.id) return Promise.resolve(false);
  return writeChangedDocs(COLLECTIONS.pilotLeads, [
    { docId: safeDocId(leadRecord.id), data: leadRecord }
  ]);
}

// ============================================================================
// ON-DEMAND MULTI-INSTANCE CACHE-MISS LOOKUPS (Cloud Run horizontal scaling)
// ============================================================================
export async function lookupApiKeyByHashFromFirestore(keyHash) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !keyHash) return null;
  try {
    // Primary unified lookup: api_keys/{keyId} queried by indexed key_hash field
    const qSnap = await withTimeout(
      db.collection(COLLECTIONS.apiKeys).where('key_hash', '==', keyHash).limit(1).get(),
      2000,
      'KEY_LOOKUP_TIMEOUT'
    );
    if (!qSnap.empty) {
      const doc = qSnap.docs[0];
      const data = doc.data();
      if (data && typeof data === 'object') {
        docDigestCache.set(`${COLLECTIONS.apiKeys}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        return data;
      }
    }
    // Fallback for any legacy doc stored directly under api_keys/{keyHash}
    const snap = await withTimeout(
      db.collection(COLLECTIONS.apiKeys).doc(safeDocId(keyHash)).get(),
      2000,
      'KEY_LOOKUP_FALLBACK_TIMEOUT'
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (data && typeof data === 'object') {
      docDigestCache.set(`${COLLECTIONS.apiKeys}:${snap.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function lookupSandboxKeyByHashFromFirestore(keyHash) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !keyHash) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.sandboxKeys).doc(safeDocId(keyHash)).get(),
      2000,
      'SANDBOX_LOOKUP_TIMEOUT'
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (data && typeof data === 'object') {
      docDigestCache.set(`${COLLECTIONS.sandboxKeys}:${snap.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function lookupAccountByUserIdFromFirestore(userId) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !userId) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.accounts).doc(safeDocId(userId)).get(),
      2000,
      'ACCOUNT_LOOKUP_TIMEOUT'
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (data && typeof data === 'object') {
      docDigestCache.set(`${COLLECTIONS.accounts}:${snap.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function lookupOwnerPoliciesFromFirestore(ownerKey) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !ownerKey) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.customPolicies).where('_owner_key', '==', ownerKey).get(),
      2000,
      'POLICY_LOOKUP_TIMEOUT'
    );
    const list = [];
    snap.forEach((doc) => {
      const data = doc.data();
      if (data && typeof data === 'object' && data.id) {
        docDigestCache.set(`${COLLECTIONS.customPolicies}:${doc.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
        const clean = { ...data };
        delete clean._owner_key;
        list.push(clean);
      }
    });
    return list;
  } catch {
    return null;
  }
}

export function syncIdempotencyRecordToFirestore(vaultKey, record) {
  if (!vaultKey || !record || typeof record !== 'object') return Promise.resolve(false);
  return writeChangedDocs(COLLECTIONS.idempotency, [
    {
      docId: safeDocId(vaultKey),
      data: {
        ...record,
        _vault_key: String(vaultKey)
      }
    }
  ]);
}

export async function lookupIdempotencyRecordFromFirestore(vaultKey) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !vaultKey) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.idempotency).doc(safeDocId(vaultKey)).get(),
      2000,
      'IDEMPOTENCY_LOOKUP_TIMEOUT'
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (!data || typeof data !== 'object') return null;
    if (data.expires_at && Date.now() > Number(data.expires_at)) return null;
    docDigestCache.set(`${COLLECTIONS.idempotency}:${snap.id}`, sha256(JSON.stringify(sanitizeForFirestore(data))));
    const clean = { ...data };
    delete clean._vault_key;
    return clean;
  } catch {
    return null;
  }
}

export function syncAuditLogEntryToFirestore(entry) {
  if (!entry || !entry.id || entry.zeroRetention) return Promise.resolve(false);
  return writeChangedDocs(COLLECTIONS.auditLogs, [
    {
      docId: safeDocId(entry.id),
      data: entry
    }
  ]);
}

export async function lookupAccountAuditLogsFromFirestore(accountId) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !accountId) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.auditLogs).where('accountId', '==', accountId).get(),
      2500,
      'AUDIT_LOGS_LOOKUP_TIMEOUT'
    );
    const list = [];
    snap.forEach((doc) => {
      const data = doc.data();
      if (data && typeof data === 'object' && data.id) {
        list.push(data);
      }
    });
    return list;
  } catch {
    return null;
  }
}

export function syncDurableReceiptToFirestore(reqId, receiptObj, accountId = null) {
  if (!reqId || !receiptObj || typeof receiptObj !== 'object') return Promise.resolve(false);
  return writeChangedDocs(COLLECTIONS.durableReceipts, [
    {
      docId: safeDocId(reqId),
      data: {
        _req_id: String(reqId),
        _account_id: accountId ? String(accountId) : null,
        receipt: receiptObj
      }
    }
  ]);
}

export async function lookupDurableReceiptFromFirestore(reqId) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !reqId) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.durableReceipts).doc(safeDocId(reqId)).get(),
      2000,
      'RECEIPT_LOOKUP_TIMEOUT'
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (!data || typeof data !== 'object' || !data.receipt) return null;
    return {
      receipt: data.receipt,
      accountId: data._account_id || null
    };
  } catch {
    return null;
  }
}

export function deleteDurableReceiptFromFirestore(reqId) {
  if (!reqId) return Promise.resolve(false);
  return deleteDurableDoc(COLLECTIONS.durableReceipts, reqId);
}

export function syncUsageEventToFirestore(ev) {
  if (!ev || !ev.request_id) return Promise.resolve(false);
  return writeChangedDocs(COLLECTIONS.usageEvents, [
    {
      docId: safeDocId(ev.request_id),
      data: ev
    }
  ]);
}

export async function lookupAccountUsageEventsFromFirestore(accountId) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected || !accountId) return null;
  try {
    const snap = await withTimeout(
      db.collection(COLLECTIONS.usageEvents).where('account_id', '==', accountId).get(),
      2500,
      'USAGE_EVENTS_LOOKUP_TIMEOUT'
    );
    const list = [];
    snap.forEach((doc) => {
      const data = doc.data();
      if (data && typeof data === 'object' && data.request_id) {
        list.push(data);
      }
    });
    return list;
  } catch {
    return null;
  }
}

export async function lookupPilotLeadFromFirestore({ idempotencyKey, email, endpoint, intent, tier } = {}) {
  const db = getAdminFirestore();
  if (!db || !durableState.connected) return null;
  try {
    if (idempotencyKey) {
      const byIdem = await withTimeout(
        db.collection(COLLECTIONS.pilotLeads).where('idempotency_key', '==', idempotencyKey).limit(1).get(),
        2000,
        'LEAD_IDEM_LOOKUP_TIMEOUT'
      );
      if (!byIdem.empty) {
        const doc = byIdem.docs[0];
        const data = doc.data();
        if (data && typeof data === 'object') return data;
      }
    }
    const cleanEmail = String(email || '').trim();
    if (cleanEmail) {
      const normEmail = cleanEmail.toLowerCase();
      const normIntent = String(intent || '').trim().toLowerCase();
      const normTier = String(tier || '').trim().toLowerCase();
      const normEndpoint = String(endpoint || '').trim();
      // Check exact email match (Firestore equality handles exact string as stored)
      const candidatesSnap = await withTimeout(
        db.collection(COLLECTIONS.pilotLeads).where('email', '==', cleanEmail).limit(20).get(),
        2000,
        'LEAD_EMAIL_LOOKUP_TIMEOUT'
      );
      for (const doc of candidatesSnap.docs) {
        const data = doc.data();
        if (!data || typeof data !== 'object') continue;
        const dEmail = String(data.email || '').trim().toLowerCase();
        const dIntent = String(data.intent || '').trim().toLowerCase();
        const dTier = String(data.tier || '').trim().toLowerCase();
        const dEndpoint = String(data.endpoint || '').trim();
        if (
          dEmail === normEmail &&
          (!normEndpoint || !dEndpoint || dEndpoint === normEndpoint) &&
          dIntent === normIntent &&
          dTier === normTier
        ) {
          return data;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function getDurableStoreStatus(liveCounts = null) {
  const isDurableVerified = Boolean(
    durableState.connected &&
    durableState.probeVerified &&
    !durableState.lastWriteFailed
  );
  const warnings = [];
  if (durableState.lastProbeOk === false && durableState.lastTransientWarning && isDurableVerified) {
    warnings.push(`transient_probe_failure (${durableState.consecutiveProbeFailures}/${PROBE_DEGRADE_THRESHOLD}): ${durableState.lastTransientWarning}`);
  }
  if (durableState.quotaCooldownUntilMs > Date.now()) {
    warnings.push(`quota_cooldown_active until ${new Date(durableState.quotaCooldownUntilMs).toISOString()}`);
  }
  return {
    connected: Boolean(durableState.connected),
    durable_verified: isDurableVerified,
    status: isDurableVerified ? 'ok' : 'degraded',
    persistence: isDurableVerified ? 'ok' : 'degraded_ephemeral',
    persistence_alert: !isDurableVerified,
    storage_engine: isDurableVerified ? 'firestore' : 'local_ephemeral_fallback',
    storage_durability: isDurableVerified ? 'durable' : 'ephemeral',
    database_id: durableState.databaseId || null,
    project_id: durableState.projectId || null,
    collections: {
      accounts: COLLECTIONS.accounts,
      live_keys: COLLECTIONS.apiKeys,
      sandbox_keys: COLLECTIONS.sandboxKeys,
      custom_policies: COLLECTIONS.customPolicies,
      policy_tombstones: COLLECTIONS.policyTombstones,
      billing_events: COLLECTIONS.billingEvents,
      pilot_leads: COLLECTIONS.pilotLeads,
      idempotency_receipts: COLLECTIONS.idempotency,
      audit_logs: COLLECTIONS.auditLogs,
      durable_receipts: COLLECTIONS.durableReceipts,
      usage_events: COLLECTIONS.usageEvents,
      health_probe: COLLECTIONS.systemHealth
    },
    last_hydrated_at: durableState.lastHydratedAt,
    probe_verified_at: durableState.lastVerifiedAt || (durableState.probeVerified ? durableState.lastProbeAt : null),
    last_probe_at: durableState.lastProbeAt,
    probe_ok: durableState.lastProbeOk === null ? isDurableVerified : Boolean(durableState.lastProbeOk),
    warnings,
    last_write_at: durableState.lastWriteAt,
    last_error_code: durableState.lastErrorCode,
    last_error_detail: durableState.lastErrorDetail,
    quota_cooldown_until: durableState.quotaCooldownUntilMs > Date.now()
      ? new Date(durableState.quotaCooldownUntilMs).toISOString()
      : null,
    writes_succeeded: durableState.writesSucceeded,
    writes_succeeded_scope: 'instance_process',
    writes_succeeded_note: 'Cumulative Firestore document writes succeeded in this container instance process since startup.',
    instance_writes_succeeded: durableState.writesSucceeded,
    writes_failed: durableState.writesFailed,
    instance_writes_failed: durableState.writesFailed,
    pending_replay_count: pendingWriteBuffer.size,
    replayed_total: replayedTotal,
    last_alert_at: lastAlertAt,
    last_recovery_at: lastRecoveryAt,
    hydrated_counts: { ...durableState.hydratedCounts },
    hydrated_counts_scope: 'startup_snapshot',
    hydrated_counts_note: 'Document counts loaded from Firestore during startup hydration snapshot (static after boot; see live_counts for current instance state).',
    startup_hydrated_counts: { ...durableState.hydratedCounts },
    live_counts: liveCounts && typeof liveCounts === 'object' ? liveCounts : null
  };
}
