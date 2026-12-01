#!/usr/bin/env node
/**
 * One-Off API Key Storage Hardening Migration (§3.3)
 * ==================================================
 * Ensures every api_keys record has:
 *   - key_hash   = sha256(plaintext_key)
 *   - key_prefix = plaintext_key.slice(0, 12)
 *   - maskedKey  = `${plaintext_key.slice(0, 10)}...${plaintext_key.slice(-4)}`
 * And deletes any legacy plaintext `key` field from storage.
 *
 * Usage:
 *   node scripts/migrate_api_keys_hash.mjs [--dry-run] [--file data/api_keys_store.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
let targetFile = path.join(process.cwd(), 'data', 'api_keys_store.json');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--file' && args[i + 1]) targetFile = path.resolve(args[++i]);
  else if (args[i].startsWith('--file=')) targetFile = path.resolve(args[i].slice('--file='.length));
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function migrateLocalStore(filePath) {
  if (!fs.existsSync(filePath)) {
    console.log(`[MigrateKeys] Local key store not found at ${filePath} (nothing to migrate).`);
    return { scanned: 0, migrated: 0, plaintextRemoved: 0 };
  }

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const entries = Array.isArray(raw)
    ? raw.map((rec) => [rec?.key_hash || (rec?.key ? sha256Hex(rec.key) : rec?.id), rec])
    : Object.entries(raw || {});

  const nextObj = {};
  let scanned = 0;
  let migrated = 0;
  let plaintextRemoved = 0;

  for (const [existingKey, rec] of entries) {
    if (!rec || typeof rec !== 'object') continue;
    scanned++;

    const hasPlaintext = typeof rec.key === 'string' && rec.key.length > 0;
    const computedHash = hasPlaintext
      ? sha256Hex(rec.key)
      : (typeof rec.key_hash === 'string' && rec.key_hash.length === 64
          ? rec.key_hash
          : (typeof existingKey === 'string' && existingKey.length === 64 ? existingKey : null));

    if (!computedHash) {
      console.warn(`[MigrateKeys] Skipping record ${rec.id || existingKey}: no key_hash or plaintext key.`);
      continue;
    }

    const updated = { ...rec };
    let changed = false;

    if (updated.key_hash !== computedHash) {
      updated.key_hash = computedHash;
      changed = true;
    }
    if (!updated.key_prefix) {
      updated.key_prefix = hasPlaintext
        ? rec.key.slice(0, 12)
        : (typeof updated.maskedKey === 'string' ? updated.maskedKey.slice(0, 12) : 'ef_live_');
      changed = true;
    }
    if (!updated.maskedKey && hasPlaintext) {
      updated.maskedKey = `${rec.key.slice(0, 10)}...${rec.key.slice(-4)}`;
      changed = true;
    }
    if ('key' in updated) {
      delete updated.key;
      plaintextRemoved++;
      changed = true;
    }
    if (changed) migrated++;

    nextObj[computedHash] = updated;
  }

  if (!dryRun) {
    fs.writeFileSync(filePath, JSON.stringify(nextObj, null, 2), 'utf8');
  }

  console.log(
    `[MigrateKeys] Local store (${filePath}): scanned=${scanned}, migrated=${migrated}, plaintextRemoved=${plaintextRemoved}${dryRun ? ' (DRY RUN)' : ''}`
  );
  return { scanned, migrated, plaintextRemoved };
}

migrateLocalStore(targetFile);
