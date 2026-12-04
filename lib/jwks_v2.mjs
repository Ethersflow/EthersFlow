/**
 * EthersFlow JWKS v2 — Key Store, History Provenance & Verification Library
 * =========================================================================
 * Implements the JWKS v2 Key History Handover directive:
 *   - §2: Static jwks-history.json + jwks_history.sha256 + byte-identical jwks.json / attestation.json
 *   - §3: Immutable key creation provenance (created_at, created_at_precision, created_at_source, fingerprint_sha256)
 *         and 4 hard cryptographic invariants enforced before publishing or rotating.
 *   - §4: Runtime boot stamping via registered_at (never overwrites created_at, never stores activated_at).
 *   - §5: Receipt signing_key_fingerprint computation and fingerprint -> kid key resolution.
 *
 * Security boundary:
 *   - ZERO private key material is ever written to the key store, history document, or JWKS responses.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ALLOWED_KEY_STATES = new Set(['active', 'retired', 'revoked']);
export const ALLOWED_PRECISIONS = new Set(['exact', 'upper_bound', 'unknown']);
export const ALLOWED_SOURCES = new Set([
  'platform_record',
  'deploy_log',
  'qa_record',
  'operator_attestation'
]);

export const ACTIVATED_AT_DEPRECATION_NOTICE =
  'activated_at is a deprecated alias of registered_at and will be removed on 2026-12-31';

/**
 * Computes lowercase hex SHA-256 over raw 32-byte Ed25519 public key bytes.
 */
export function computePublicKeyFingerprint(rawPub32) {
  if (!Buffer.isBuffer(rawPub32) || rawPub32.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key buffer, got ${rawPub32?.length ?? 'invalid'}`);
  }
  return crypto.createHash('sha256').update(rawPub32).digest('hex');
}

/**
 * Derives an Ed25519 public/private keypair and raw 32-byte representations from a seed string.
 */
export function deriveEd25519KeyFromSeed(seedString) {
  const seed = crypto.createHash('sha256').update(String(seedString), 'utf8').digest();
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: 'der',
    type: 'pkcs8'
  });
  const publicKey = crypto.createPublicKey(privateKey);
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  return {
    privateKey,
    publicKey,
    spkiDer,
    rawPub,
    public_key_hex: rawPub.toString('hex'),
    x: rawPub.toString('base64url'),
    fingerprint_sha256: computePublicKeyFingerprint(rawPub),
    spki_hex: spkiDer.toString('hex'),
    pem: publicKey.export({ format: 'pem', type: 'spki' })
  };
}

/**
 * Reconstructs a Node.js KeyObject from a 32-byte raw Ed25519 public key (hex or base64url x).
 */
export function publicKeyObjectFromRecord(keyRec) {
  let raw = null;
  if (typeof keyRec?.public_key_hex === 'string' && /^[0-9a-f]{64}$/i.test(keyRec.public_key_hex)) {
    raw = Buffer.from(keyRec.public_key_hex, 'hex');
  } else if (typeof keyRec?.x === 'string' && keyRec.x.length > 0) {
    raw = Buffer.from(keyRec.x, 'base64url');
  }
  if (!raw || raw.length !== 32) return null;
  // Ed25519 SPKI DER header (12 bytes): 302a300506032b6570032100
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  return crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, raw]),
    format: 'der',
    type: 'spki'
  });
}

/**
 * Deep-sorts all object keys recursively for deterministic canonical JSON serialization
 * matching Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`
 * and `jq -cS`.
 */
function deepSortKeys(value) {
  if (Array.isArray(value)) {
    return value.map(deepSortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = deepSortKeys(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes the §2.4 canonical history digest over { keys, gaps, withheld_claims }.
 * Excludes generated_at and digest by specification.
 */
export function computeHistoryDigest({ keys, gaps, withheld_claims }) {
  const canonicalBody = deepSortKeys({
    keys: Array.isArray(keys) ? keys : [],
    gaps: Array.isArray(gaps) ? gaps : [],
    withheld_claims: Array.isArray(withheld_claims) ? withheld_claims : []
  });
  const canonicalJson = JSON.stringify(canonicalBody);
  const hex = crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

/**
 * Enforces the four mandatory JWKS v2 invariants (§3) before any key store is published or rotated:
 *   1. Exactly one key has key_state === "active".
 *   2. No two keys share a non-null fingerprint_sha256.
 *   3. Every non-null fingerprint_sha256 equals sha256 of its own 32-byte key material.
 *   4. created_at is null if and only if created_at_precision is "unknown".
 */
export function assertKeyStoreInvariants(store) {
  if (!store || !Array.isArray(store.keys) || store.keys.length === 0) {
    throw new Error('JWKS_INVARIANT_VIOLATION: key store must contain a non-empty keys array');
  }

  let activeCount = 0;
  const seenFingerprints = new Map();

  for (const k of store.keys) {
    if (!k || typeof k !== 'object') {
      throw new Error('JWKS_INVARIANT_VIOLATION: key entry must be an object');
    }
    const kid = String(k.kid || '(missing-kid)');

    if (!ALLOWED_KEY_STATES.has(k.key_state)) {
      throw new Error(`JWKS_INVARIANT_VIOLATION [${kid}]: invalid key_state "${k.key_state}"`);
    }
    if (!ALLOWED_PRECISIONS.has(k.created_at_precision)) {
      throw new Error(`JWKS_INVARIANT_VIOLATION [${kid}]: invalid created_at_precision "${k.created_at_precision}"`);
    }
    if (!ALLOWED_SOURCES.has(k.created_at_source)) {
      throw new Error(`JWKS_INVARIANT_VIOLATION [${kid}]: invalid created_at_source "${k.created_at_source}"`);
    }

    // Invariant 1 tracker
    if (k.key_state === 'active') {
      activeCount++;
    }

    // Invariant 4: created_at === null <=> created_at_precision === "unknown"
    const isCreatedNull = k.created_at === null || k.created_at === undefined;
    const isUnknownPrecision = k.created_at_precision === 'unknown';
    if (isCreatedNull !== isUnknownPrecision) {
      throw new Error(
        `JWKS_INVARIANT_VIOLATION [${kid}]: created_at (${String(k.created_at)}) must be null iff created_at_precision ("${k.created_at_precision}") is "unknown"`
      );
    }

    // Never allow boot/ephemeral fields in the authoritative store
    if ('activated_at' in k || 'registered_at' in k) {
      throw new Error(
        `JWKS_INVARIANT_VIOLATION [${kid}]: runtime fields activated_at/registered_at must never be stored`
      );
    }

    // Material & fingerprint verification (Invariants 2 & 3)
    const hasHex = typeof k.public_key_hex === 'string' && k.public_key_hex.length > 0;
    const hasX = typeof k.x === 'string' && k.x.length > 0;
    const hasFp = typeof k.fingerprint_sha256 === 'string' && k.fingerprint_sha256.length > 0;

    if (k.key_state === 'active' && (!hasHex || !hasX || !hasFp)) {
      throw new Error(`JWKS_INVARIANT_VIOLATION [${kid}]: active key must have x, public_key_hex, and fingerprint_sha256`);
    }

    if (hasHex || hasX || hasFp) {
      if (!hasHex || !hasX || !hasFp) {
        throw new Error(
          `JWKS_INVARIANT_VIOLATION [${kid}]: x, public_key_hex, and fingerprint_sha256 must all be present or all null`
        );
      }
      const hexBuf = Buffer.from(k.public_key_hex, 'hex');
      const xBuf = Buffer.from(k.x, 'base64url');
      if (hexBuf.length !== 32 || xBuf.length !== 32 || !hexBuf.equals(xBuf)) {
        throw new Error(`JWKS_INVARIANT_VIOLATION [${kid}]: x and public_key_hex do not decode to identical 32-byte key material`);
      }
      const expectedFp = computePublicKeyFingerprint(hexBuf);
      if (k.fingerprint_sha256 !== expectedFp) {
        throw new Error(
          `JWKS_INVARIANT_VIOLATION [${kid}]: fingerprint_sha256 "${k.fingerprint_sha256}" != sha256(key_material) "${expectedFp}"`
        );
      }
      // Invariant 2: no two keys share a fingerprint_sha256
      if (seenFingerprints.has(expectedFp)) {
        throw new Error(
          `JWKS_INVARIANT_VIOLATION [${kid}]: duplicate fingerprint_sha256 "${expectedFp}" already used by "${seenFingerprints.get(expectedFp)}"`
        );
      }
      seenFingerprints.set(expectedFp, kid);
    }
  }

  // Invariant 1: exactly one active key
  if (activeCount !== 1) {
    throw new Error(`JWKS_INVARIANT_VIOLATION: expected exactly 1 active key, found ${activeCount}`);
  }

  return true;
}

/**
 * Normalizes a key record into the exact §2.1 field order for deterministic history rendering.
 */
export function normalizeHistoryKeyEntry(k) {
  return {
    kty: k.kty || 'OKP',
    crv: k.crv || 'Ed25519',
    alg: k.alg || 'Ed25519',
    use: k.use || 'sig',
    kid: k.kid,
    aliases: Array.isArray(k.aliases) ? [...k.aliases] : [],
    x: k.x ?? null,
    public_key_hex: k.public_key_hex ?? null,
    fingerprint_sha256: k.fingerprint_sha256 ?? null,
    attestation_version: k.attestation_version || '4.0',
    key_state: k.key_state,
    created_at: k.created_at ?? null,
    created_at_precision: k.created_at_precision,
    created_at_source: k.created_at_source,
    retired_at: k.retired_at ?? null,
    revocation_reason: k.revocation_reason ?? null,
    note: k.note ?? '',
    evidence: Array.isArray(k.evidence) ? [...k.evidence] : []
  };
}

/**
 * Renders the full jwks-history.json document (exact §2.1 field order, indent 2, single trailing newline)
 * along with its sha256sum file content (§2.2).
 */
export function renderHistoryArtifacts(store, generatedAt) {
  assertKeyStoreInvariants(store);

  const keys = store.keys.map(normalizeHistoryKeyEntry);
  const gaps = Array.isArray(store.gaps) ? store.gaps : [];
  const withheld_claims = Array.isArray(store.withheld_claims) ? store.withheld_claims : [];
  const digest = computeHistoryDigest({ keys, gaps, withheld_claims });

  const doc = {
    schema_version: 1,
    generated_at: generatedAt || store.generated_at || new Date().toISOString(),
    keys,
    gaps,
    withheld_claims,
    digest
  };

  const historyJson = JSON.stringify(doc, null, 2) + '\n';
  const fileSha256 = crypto.createHash('sha256').update(historyJson, 'utf8').digest('hex');
  const checksumText = `${fileSha256}  jwks_history.json\n`;

  return {
    doc,
    historyJson,
    fileSha256,
    checksumText
  };
}

/**
 * Renders the §2.5 single-active-key JWKS v2 document (byte-identical for jwks.json and attestation.json).
 * created_at, created_at_precision, created_at_source, and fingerprint_sha256 come strictly from the store.
 * registered_at and serving_revision are live runtime values; activated_at is a deprecated render-time alias.
 */
export function renderActiveJwksJson(store, { registeredAt, servingRevision }) {
  assertKeyStoreInvariants(store);
  const activeKey = store.keys.find((k) => k.key_state === 'active');
  if (!activeKey) {
    throw new Error('JWKS_INVARIANT_VIOLATION: active key missing');
  }

  const doc = {
    schema_version: 2,
    keys: [
      {
        kty: activeKey.kty || 'OKP',
        crv: activeKey.crv || 'Ed25519',
        alg: activeKey.alg || 'Ed25519',
        use: activeKey.use || 'sig',
        kid: activeKey.kid,
        aliases: Array.isArray(activeKey.aliases) ? [...activeKey.aliases] : [],
        x: activeKey.x,
        public_key_hex: activeKey.public_key_hex,
        fingerprint_sha256: activeKey.fingerprint_sha256,
        attestation_version: activeKey.attestation_version || '4.0',
        key_state: 'active',
        created_at: activeKey.created_at,
        created_at_precision: activeKey.created_at_precision,
        created_at_source: activeKey.created_at_source,
        registered_at: registeredAt,
        serving_revision: servingRevision,
        activated_at: registeredAt
      }
    ],
    history_url: '/.well-known/jwks-history.json',
    deprecations: [ACTIVATED_AT_DEPRECATION_NOTICE]
  };

  return {
    doc,
    json: JSON.stringify(doc, null, 2) + '\n'
  };
}

/**
 * Loads or initializes the persistent attestation key store.
 * - Reads ETHERSFLOW_KEY_STORE_PATH (default: <cwd>/data/attestation_key_store.json).
 * - On first boot, seeds from the static history document (public/.well-known/jwks-history.json)
 *   without ever persisting runtime fields (registered_at / activated_at) or rewriting created_at.
 */
export function loadOrInitAttestationKeyStore({
  cwd = process.cwd(),
  storePath = process.env.ETHERSFLOW_KEY_STORE_PATH || '',
  historyPath = process.env.ETHERSFLOW_JWKS_HISTORY_PATH || ''
} = {}) {
  const resolvedStorePath = storePath
    ? path.resolve(storePath)
    : path.join(cwd, 'data', 'attestation_key_store.json');

  const candidateHistoryPaths = [
    historyPath ? path.resolve(historyPath) : null,
    path.join(cwd, 'public', '.well-known', 'jwks-history.json'),
    path.join(cwd, 'dist', '.well-known', 'jwks-history.json')
  ].filter(Boolean);

  let store = null;
  if (fs.existsSync(resolvedStorePath)) {
    const raw = JSON.parse(fs.readFileSync(resolvedStorePath, 'utf8'));
    store = {
      schema_version: 1,
      generated_at: raw.generated_at || null,
      keys: Array.isArray(raw.keys) ? raw.keys.map(normalizeHistoryKeyEntry) : [],
      gaps: Array.isArray(raw.gaps) ? raw.gaps : [],
      withheld_claims: Array.isArray(raw.withheld_claims) ? raw.withheld_claims : []
    };
  } else {
    let seedDoc = null;
    for (const hp of candidateHistoryPaths) {
      if (fs.existsSync(hp)) {
        seedDoc = JSON.parse(fs.readFileSync(hp, 'utf8'));
        break;
      }
    }
    if (!seedDoc) {
      throw new Error(
        `Attestation key store not found at ${resolvedStorePath} and no seed history found at ${candidateHistoryPaths.join(', ')}`
      );
    }
    store = {
      schema_version: 1,
      generated_at: seedDoc.generated_at,
      keys: Array.isArray(seedDoc.keys) ? seedDoc.keys.map(normalizeHistoryKeyEntry) : [],
      gaps: Array.isArray(seedDoc.gaps) ? seedDoc.gaps : [],
      withheld_claims: Array.isArray(seedDoc.withheld_claims) ? seedDoc.withheld_claims : []
    };
    try {
      fs.mkdirSync(path.dirname(resolvedStorePath), { recursive: true });
      fs.writeFileSync(resolvedStorePath, JSON.stringify(store, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600
      });
    } catch {
      // Read-only container FS is safe: store remains authoritative in memory from static seed
    }
  }

  assertKeyStoreInvariants(store);
  return { store, storePath: resolvedStorePath };
}

/**
 * Resolves the static file path for jwks-history.json or jwks_history.sha256.
 */
export function resolveStaticWellKnownFile(filename, { cwd = process.cwd(), envOverridePath = '' } = {}) {
  const candidates = [
    envOverridePath ? path.resolve(envOverridePath) : null,
    path.join(cwd, 'public', '.well-known', filename),
    path.join(cwd, 'dist', '.well-known', filename)
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      return p;
    }
  }
  return null;
}

/**
 * Resolves a public key record from the key store for receipt verification (§5 & §13.2):
 *   1. signing_key_fingerprint (exact SHA-256 of 32-byte public key)
 *   2. kid (key_id, checking kid and aliases)
 *   3. inline public_key_hex / public_key_base64url matched by fingerprint against history
 *
 * Exact §13.2 error codes:
 *   UNKNOWN_SIGNING_KEY_FINGERPRINT | AMBIGUOUS_KEY | KEY_REVOKED | KEY_MATERIAL_UNAVAILABLE | UNKNOWN_KEY
 */
export function resolveKeyForVerification(store, attestation = {}) {
  const keys = Array.isArray(store?.keys) ? store.keys : [];
  const fp =
    typeof attestation.signing_key_fingerprint === 'string' && attestation.signing_key_fingerprint.trim()
      ? attestation.signing_key_fingerprint.trim().toLowerCase()
      : null;
  const kid =
    typeof attestation.key_id === 'string' && attestation.key_id.trim()
      ? attestation.key_id.trim()
      : (typeof attestation.kid === 'string' && attestation.kid.trim() ? attestation.kid.trim() : null);

  // 1. Fingerprint resolution (immune to kid ambiguity / reuse)
  if (fp) {
    const match = keys.find(
      (k) => typeof k.fingerprint_sha256 === 'string' && k.fingerprint_sha256.toLowerCase() === fp
    );
    if (match) {
      if (match.key_state === 'revoked') {
        return { ok: false, error: 'KEY_REVOKED', matchedBy: 'signing_key_fingerprint', key: match };
      }
      const pubObj = publicKeyObjectFromRecord(match);
      if (!pubObj) {
        return { ok: false, error: 'KEY_MATERIAL_UNAVAILABLE', matchedBy: 'signing_key_fingerprint', key: match };
      }
      return { ok: true, matchedBy: 'signing_key_fingerprint', key: match, publicKey: pubObj };
    }
    return { ok: false, error: 'UNKNOWN_SIGNING_KEY_FINGERPRINT', matchedBy: 'signing_key_fingerprint', key: null };
  }

  // 2. kid resolution
  if (kid) {
    const matches = keys.filter(
      (k) => k.kid === kid || (Array.isArray(k.aliases) && k.aliases.includes(kid))
    );
    if (matches.length === 1) {
      const match = matches[0];
      if (match.key_state === 'revoked') {
        return { ok: false, error: 'KEY_REVOKED', matchedBy: 'kid', key: match };
      }
      const pubObj = publicKeyObjectFromRecord(match);
      if (!pubObj) {
        return { ok: false, error: 'KEY_MATERIAL_UNAVAILABLE', matchedBy: 'kid', key: match };
      }
      return { ok: true, matchedBy: 'kid', key: match, publicKey: pubObj };
    }
    if (matches.length > 1) {
      return { ok: false, error: 'AMBIGUOUS_KEY', matchedBy: 'kid', key: null };
    }
    return { ok: false, error: 'UNKNOWN_KEY', matchedBy: 'kid', key: null };
  }

  // 3. Inline public key bytes (resolved against history by fingerprint so revoked/unknown keys never slip past)
  let inlineRaw = null;
  if (typeof attestation.public_key_hex === 'string' && /^[0-9a-f]{64}$/i.test(attestation.public_key_hex.trim())) {
    inlineRaw = Buffer.from(attestation.public_key_hex.trim(), 'hex');
  } else if (typeof attestation.public_key_base64url === 'string' && attestation.public_key_base64url.trim()) {
    const decoded = Buffer.from(attestation.public_key_base64url.trim(), 'base64url');
    if (decoded.length === 32) inlineRaw = decoded;
  }
  if (inlineRaw) {
    const inlineFp = computePublicKeyFingerprint(inlineRaw);
    const match = keys.find(
      (k) => typeof k.fingerprint_sha256 === 'string' && k.fingerprint_sha256.toLowerCase() === inlineFp
    );
    if (match) {
      if (match.key_state === 'revoked') {
        return { ok: false, error: 'KEY_REVOKED', matchedBy: 'inline_public_key', key: match };
      }
      const pubObj = publicKeyObjectFromRecord(match);
      if (!pubObj) {
        return { ok: false, error: 'KEY_MATERIAL_UNAVAILABLE', matchedBy: 'inline_public_key', key: match };
      }
      return { ok: true, matchedBy: 'inline_public_key', key: match, publicKey: pubObj };
    }
    return { ok: false, error: 'UNKNOWN_KEY', matchedBy: 'inline_public_key', key: null };
  }

  return { ok: false, error: 'UNKNOWN_KEY', matchedBy: null, key: null };
}

/**
 * Full §13.1 & §13.2 receipt verification pipeline with strict precedence:
 *   1. Structure check (canonical_payload + signature present) -> 400 MALFORMED_RECEIPT
 *   2. payload_hash consistency check (if declared != sha256(canonical_payload)) -> 200 PAYLOAD_HASH_MISMATCH
 *   3. Key resolution (fingerprint -> kid -> inline) -> 200 <resolution error code>
 *   4. RFC 8032 Ed25519 signature verification -> 200 SIGNATURE_INVALID or verified: true
 */
export function verifyReceiptWithHistory(store, body) {
  const nowIso = new Date().toISOString();
  const isObj = body !== null && typeof body === 'object' && !Array.isArray(body);
  const att = isObj
    ? (body.attestation && typeof body.attestation === 'object' && !Array.isArray(body.attestation)
        ? body.attestation
        : body)
    : null;

  const canonical = att && typeof att.canonical_payload === 'string' ? att.canonical_payload : '';
  const sigHex = att && typeof att.signature === 'string' ? att.signature.trim() : '';

  // 1. Structure check (HTTP 400 MALFORMED_RECEIPT)
  if (!att || !canonical || !sigHex) {
    return {
      httpStatus: 400,
      payload: {
        verified: false,
        error: 'MALFORMED_RECEIPT',
        key_id: att?.key_id || att?.kid || null,
        signing_key_fingerprint: att?.signing_key_fingerprint || null,
        key_state: null,
        matched_by: null,
        algorithm: 'Ed25519-EdDSA',
        payload_hash: null,
        timestamp: nowIso
      }
    };
  }

  // 2. Hash consistency check (HTTP 200 PAYLOAD_HASH_MISMATCH) — runs BEFORE key resolution
  const computedHash = crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
  const declaredHash = att.payload_hash;
  if (declaredHash !== undefined && declaredHash !== null) {
    if (typeof declaredHash !== 'string' || declaredHash !== computedHash) {
      return {
        httpStatus: 200,
        payload: {
          verified: false,
          error: 'PAYLOAD_HASH_MISMATCH',
          key_id: att.key_id || att.kid || null,
          signing_key_fingerprint: att.signing_key_fingerprint || null,
          key_state: null,
          matched_by: null,
          algorithm: 'Ed25519-EdDSA',
          payload_hash: computedHash,
          declared_payload_hash: declaredHash,
          timestamp: nowIso
        }
      };
    }
  }

  // 3. Key resolution (fingerprint -> kid -> inline)
  const resolved = resolveKeyForVerification(store, att);
  if (!resolved.ok || !resolved.publicKey) {
    return {
      httpStatus: 200,
      payload: {
        verified: false,
        error: resolved.error || 'UNKNOWN_KEY',
        key_id: resolved.key?.kid || att.key_id || att.kid || null,
        signing_key_fingerprint: resolved.key?.fingerprint_sha256 || att.signing_key_fingerprint || null,
        key_state: resolved.key?.key_state || null,
        matched_by: resolved.matchedBy,
        algorithm: 'Ed25519-EdDSA',
        payload_hash: computedHash,
        timestamp: nowIso
      }
    };
  }

  // 4. Ed25519 signature verification
  let sigValid = false;
  if (/^[0-9a-f]{128}$/i.test(sigHex)) {
    try {
      sigValid = crypto.verify(
        null,
        Buffer.from(canonical, 'utf8'),
        resolved.publicKey,
        Buffer.from(sigHex, 'hex')
      );
    } catch {
      sigValid = false;
    }
  }

  if (!sigValid) {
    return {
      httpStatus: 200,
      payload: {
        verified: false,
        error: 'SIGNATURE_INVALID',
        key_id: resolved.key?.kid || att.key_id || null,
        signing_key_fingerprint: resolved.key?.fingerprint_sha256 || att.signing_key_fingerprint || null,
        key_state: resolved.key?.key_state || null,
        matched_by: resolved.matchedBy,
        algorithm: 'Ed25519-EdDSA',
        payload_hash: computedHash,
        timestamp: nowIso
      }
    };
  }

  return {
    httpStatus: 200,
    payload: {
      verified: true,
      error: null,
      verification_status: resolved.key?.key_state === 'retired' ? 'VERIFIED_RETIRED_KEY' : 'VERIFIED_ACTIVE_KEY',
      key_id: resolved.key.kid,
      signing_key_fingerprint: resolved.key.fingerprint_sha256,
      key_state: resolved.key.key_state,
      matched_by: resolved.matchedBy,
      algorithm: 'Ed25519-EdDSA',
      payload_hash: computedHash,
      timestamp: nowIso
    }
  };
}
