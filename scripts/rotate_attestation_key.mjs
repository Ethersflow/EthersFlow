#!/usr/bin/env node
/**
 * EthersFlow JWKS v2 Key Rotation Runbook Script (§7)
 * ===================================================
 * Executes the 5-step atomic rotation sequence:
 *   1. Derive the new Ed25519 key material from a seed env var (NEVER persisted) and
 *      create its store record with created_at (exact / platform_record) and fingerprint_sha256.
 *   2. Retire the currently active key (key_state: "retired", retired_at: now) WITHOUT deleting
 *      it or clearing its key material, and WITHOUT touching its created_at.
 *   3. Assert all 4 cryptographic invariants (§3) — aborts immediately on any violation.
 *   4. Atomically write updated key store, jwks-history.json (recomputed §2.4 digest),
 *      and jwks_history.sha256 (matching exact bytes).
 *   5. Optionally verify a pre-rotation receipt JSON against the newly regenerated history
 *      to prove the retired key resolves and cryptographically verifies.
 *
 * Security:
 *   - Private seed is read strictly from process.env[seedEnv] and never written to disk or stdout.
 *
 * Usage:
 *   NEW_ATTESTATION_SEED=... node scripts/rotate_attestation_key.mjs \
 *     --new-kid ef_attest_v6 \
 *     --seed-env NEW_ATTESTATION_SEED \
 *     --store data/attestation_key_store.json \
 *     --history-out public/.well-known/jwks-history.json \
 *     --sha-out public/.well-known/jwks_history.sha256 \
 *     [--note "Scheduled rotation ..."] \
 *     [--verify-receipt /path/to/pre_rotation_receipt.json] \
 *     [--dry-run]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  deriveEd25519KeyFromSeed,
  assertKeyStoreInvariants,
  renderHistoryArtifacts,
  loadOrInitAttestationKeyStore,
  resolveKeyForVerification
} from '../lib/jwks_v2.mjs';

function parseArgs(argv) {
  const opts = {
    newKid: '',
    seedEnv: 'NEW_ATTESTATION_SEED',
    storePath: path.join(process.cwd(), 'data', 'attestation_key_store.json'),
    historyOut: path.join(process.cwd(), 'public', '.well-known', 'jwks-history.json'),
    shaOut: path.join(process.cwd(), 'public', '.well-known', 'jwks_history.sha256'),
    note: '',
    evidence: '',
    verifyReceipt: '',
    dryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--new-kid' && argv[i + 1]) opts.newKid = argv[++i];
    else if (a === '--seed-env' && argv[i + 1]) opts.seedEnv = argv[++i];
    else if (a === '--store' && argv[i + 1]) opts.storePath = path.resolve(argv[++i]);
    else if (a === '--history-out' && argv[i + 1]) opts.historyOut = path.resolve(argv[++i]);
    else if (a === '--sha-out' && argv[i + 1]) opts.shaOut = path.resolve(argv[++i]);
    else if (a === '--note' && argv[i + 1]) opts.note = argv[++i];
    else if (a === '--evidence' && argv[i + 1]) opts.evidence = argv[++i];
    else if (a === '--verify-receipt' && argv[i + 1]) opts.verifyReceipt = path.resolve(argv[++i]);
    else if (a === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.newKid || !/^[a-zA-Z0-9._-]{3,64}$/.test(opts.newKid)) {
    console.error('Error: --new-kid <valid_kid> is required (e.g. ef_attest_v6).');
    process.exit(1);
  }
  const seedVal = process.env[opts.seedEnv];
  if (!seedVal || !String(seedVal).trim()) {
    console.error(`Error: environment variable ${opts.seedEnv} must be set with the new private seed.`);
    process.exit(1);
  }

  // Load existing authoritative key store and assert current invariants first
  const { store } = loadOrInitAttestationKeyStore({
    storePath: opts.storePath,
    historyPath: opts.historyOut
  });

  if (store.keys.some((k) => k.kid === opts.newKid)) {
    console.error(`Error: kid "${opts.newKid}" already exists in key store. Never reuse a kid.`);
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const derived = deriveEd25519KeyFromSeed(seedVal);

  // Step 1 & 3: Clone keys, retire current active key (preserve material & created_at), append new active key
  const nextKeys = store.keys.map((k) => {
    if (k.key_state === 'active') {
      return {
        ...k,
        key_state: 'retired',
        retired_at: nowIso
      };
    }
    return { ...k };
  });

  const newRecord = {
    kty: 'OKP',
    crv: 'Ed25519',
    alg: 'Ed25519',
    use: 'sig',
    kid: opts.newKid,
    aliases: [],
    x: derived.x,
    public_key_hex: derived.public_key_hex,
    fingerprint_sha256: derived.fingerprint_sha256,
    attestation_version: '4.0',
    key_state: 'active',
    created_at: nowIso,
    created_at_precision: 'exact',
    created_at_source: 'platform_record',
    retired_at: null,
    revocation_reason: null,
    note: opts.note || `Rotated active attestation key (${opts.newKid}) created on ${nowIso}.`,
    evidence: [
      opts.evidence || `Platform key rotation ${nowIso}: ${opts.newKid} created and written to store prior to signing.`
    ]
  };
  nextKeys.push(newRecord);

  const nextStore = {
    schema_version: 1,
    generated_at: nowIso,
    keys: nextKeys,
    gaps: store.gaps || [],
    withheld_claims: store.withheld_claims || []
  };

  // Step 2: Assert all 4 mandatory invariants (two active keys or duplicate fingerprint aborts rotation)
  assertKeyStoreInvariants(nextStore);

  // Step 4: Render history document + checksum
  const artifacts = renderHistoryArtifacts(nextStore, nowIso);

  // Step 5 (pre-write / post-write verification): verify pre-rotation receipt if provided
  let receiptVerification = null;
  if (opts.verifyReceipt) {
    const receipt = JSON.parse(fs.readFileSync(opts.verifyReceipt, 'utf8'));
    const att = receipt.attestation || receipt;
    const resolved = resolveKeyForVerification(nextStore, att);
    if (!resolved.ok || !resolved.publicKey) {
      console.error(`ROTATION ABORTED: Pre-rotation receipt failed key resolution: ${resolved.error}`);
      process.exit(1);
    }
    const sigOk = crypto.verify(
      null,
      Buffer.from(att.canonical_payload || '', 'utf8'),
      resolved.publicKey,
      Buffer.from(att.signature || '', 'hex')
    );
    if (!sigOk || resolved.key.key_state !== 'retired') {
      console.error(
        `ROTATION ABORTED: Pre-rotation receipt check failed (sigOk=${sigOk}, resolved_state=${resolved.key.key_state}).`
      );
      process.exit(1);
    }
    receiptVerification = {
      verified: true,
      kid: resolved.key.kid,
      key_state: resolved.key.key_state,
      matched_by: resolved.matchedBy,
      fingerprint_sha256: resolved.key.fingerprint_sha256
    };
  }

  if (!opts.dryRun) {
    writeAtomic(opts.storePath, JSON.stringify(nextStore, null, 2) + '\n');
    writeAtomic(opts.historyOut, artifacts.historyJson);
    writeAtomic(opts.shaOut, artifacts.checksumText);
  }

  console.log(JSON.stringify({
    ok: true,
    dry_run: opts.dryRun,
    rotated_at: nowIso,
    new_active_kid: opts.newKid,
    new_fingerprint_sha256: derived.fingerprint_sha256,
    history_digest: artifacts.doc.digest,
    history_file_sha256: artifacts.fileSha256,
    key_states: nextStore.keys.map((k) => ({ kid: k.kid, key_state: k.key_state })),
    pre_rotation_receipt_check: receiptVerification
  }, null, 2));
}

main();
