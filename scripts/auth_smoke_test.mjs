#!/usr/bin/env node
/**
 * Automated Post-Deploy Auth Smoke Test & Anti-Regression Gate
 * ============================================================
 * Zero-Tolerance Key Governance & Rotation Policy:
 * 1. Env ETHERSFLOW_ALLOWED_KEYS is the SINGLE SOURCE OF TRUTH.
 *    The snapshot is a FLOOR for regression detection only — it NEVER adds keys.
 * 2. Minimum Key-Class Set: Exactly >= 2 key classes required (Prod + QA).
 * 3. Gateway Sync: /api/v1/health/auth-smoke must return HTTP 200 and exactly match env key count.
 * 4. Revocation Verification: Keys missing from env are treated as REVOKED;
 *    the diff engine probes them and asserts they return 401 Unauthorized.
 * 5. Positive Probes: All active env keys must return 200 OK with signed receipt.
 * 6. Negative Probes: Junk token and burned sovereign key must return 401 FAIL_CLOSED.
 *
 * Exit code 0: Deploy verified operational with exact allow-list.
 * Exit code 1: Deploy rejected / failed.
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = process.env.TARGET_URL || process.env.ETHERSFLOW_BASE_URL || 'http://localhost:3000';
const SNAPSHOT_PATH = path.join(process.cwd(), '.ethersflow_allowlist_snapshot.json');

function maskKey(key) {
  if (!key || typeof key !== 'string') return '***';
  if (key.length <= 12) return '***';
  return `${key.slice(0, 10)}...${key.slice(-4)}`;
}

// 1. Env is the SINGLE SOURCE OF TRUTH — no merge from files or snapshots
const envKeysRaw = String(process.env.ETHERSFLOW_ALLOWED_KEYS || process.env.ETHERSFLOW_API_KEY || '').trim();

const activeKeys = Array.from(new Set(
  envKeysRaw
    .split(/[\s,]+/)
    .map(k => k.trim())
    .filter(Boolean)
));

async function probeEndpoint(pathname, method = 'GET', bearer = null, payload = null) {
  const url = new URL(pathname, BASE_URL);
  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;

  const headers = {
    'User-Agent': 'EthersFlow-Deploy-Smoke-Harness/3.0'
  };

  let bodyData = null;
  if (payload) {
    bodyData = JSON.stringify(payload);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(bodyData);
  }

  if (bearer) {
    headers['Authorization'] = `Bearer ${bearer}`;
  }

  return new Promise((resolve) => {
    const req = client.request(url, {
      method,
      headers,
      timeout: 15000
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          is401: res.statusCode === 401,
          json,
          rawBody: body
        });
      });
    });

    req.on('error', (err) => {
      resolve({ status: 0, ok: false, error: err.message });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, ok: false, error: 'TIMEOUT' });
    });

    if (bodyData) req.write(bodyData);
    req.end();
  });
}

async function runSmokeTest() {
  console.log('='.repeat(75));
  console.log(' ETHERSFLOW DEPLOY SMOKE TEST: SINGLE-SOURCE OF TRUTH & ROTATION GUARD');
  console.log(' Target URL: ', BASE_URL);
  console.log(' Active Keys:', activeKeys.length);
  console.log(' Timestamp:  ', new Date().toISOString());
  console.log('='.repeat(75));

  let failureCount = 0;

  // STEP 1: Assert minimum key-class set (Requirement 1 & 2)
  console.log(`\n[1/5] Checking Active Key Classes (Source of truth: ETHERSFLOW_ALLOWED_KEYS)...`);
  if (activeKeys.length < 2) {
    console.error(`  ❌ [FATAL] Insufficient active key classes in ETHERSFLOW_ALLOWED_KEYS!`);
    console.error(`     Found ${activeKeys.length}, required >= 2 (current Prod + current QA).`);
    console.error(`     A deploy that drops an allow-listed key class is a FAILED deploy, full stop.`);
    failureCount++;
  } else {
    console.log(`  ✓ Active allow-list satisfied: exactly ${activeKeys.length} key classes configured.`);
    for (let i = 0; i < activeKeys.length; i++) {
      console.log(`    [Key ${i + 1}] ${maskKey(activeKeys[i])}`);
    }
  }

  // STEP 2: Gateway Health & Allow-List Count Sync
  console.log(`\n[2/5] Querying Gateway Auth Smoke Probe (/api/v1/health/auth-smoke)...`);
  const healthRes = await probeEndpoint('/api/v1/health/auth-smoke');
  if (!healthRes.ok) {
    console.error(`  ❌ Gateway auth-smoke health probe returned HTTP ${healthRes.status}!`);
    if (healthRes.json) console.error(`     Payload: ${JSON.stringify(healthRes.json)}`);
    failureCount++;
  } else if (!healthRes.json || healthRes.json.allowlist_count !== activeKeys.length) {
    console.error(`  ❌ Allow-list count mismatch!`);
    console.error(`     Gateway reports ${healthRes.json?.allowlist_count} keys, but env has ${activeKeys.length} keys.`);
    console.error(`     Snapshot-union merge or stale key leakage detected!`);
    failureCount++;
  } else {
    console.log(`  ✓ Gateway confirmed active allowlist_count: ${healthRes.json.allowlist_count} (in sync with env).`);
  }

  // STEP 3: Snapshot Diff Engine (Revocation Detection & Revocation Probe)
  console.log(`\n[3/5] Running Snapshot Diff Engine (Detecting Rotations & Revocations)...`);
  let previousSnapshot = null;
  if (fs.existsSync(SNAPSHOT_PATH)) {
    try {
      previousSnapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    } catch {}
  }

  const probePayload = {
    agent_action: "Post-deploy automated gate verification heartbeat",
    persona_preset: "financial_compliance"
  };

  if (previousSnapshot && Array.isArray(previousSnapshot.keys)) {
    const activeSet = new Set(activeKeys);
    const revokedKeys = previousSnapshot.keys.filter(k => k && !activeSet.has(k.trim()));
    const newKeys = activeKeys.filter(k => !previousSnapshot.keys.includes(k));

    if (newKeys.length > 0) {
      console.log(`  ℹ ${newKeys.length} new/rotated key(s) introduced: ${newKeys.map(maskKey).join(', ')}`);
    }

    if (revokedKeys.length > 0) {
      console.log(`  ⚠️ ${revokedKeys.length} key(s) rotated/revoked from prior snapshot: ${revokedKeys.map(maskKey).join(', ')}`);
      console.log(`     Verifying revoked key(s) strictly return 401 Unauthorized...`);
      for (const rk of revokedKeys) {
        const revRes = await probeEndpoint('/api/v1/verify', 'POST', rk, probePayload);
        if (revRes.is401) {
          console.log(`     ✓ Revoked key (${maskKey(rk)}) successfully rejected with 401 Unauthorized.`);
        } else {
          console.error(`     ❌ CRITICAL F-10 REGRESSION: Revoked key (${maskKey(rk)}) returned HTTP ${revRes.status} instead of 401!`);
          console.error(`        Stale key still accepted by server!`);
          failureCount++;
        }
      }
    } else {
      console.log(`  ✓ No keys revoked compared to prior snapshot.`);
    }
  } else {
    console.log(`  ℹ Initializing new baseline snapshot with ${activeKeys.length} keys.`);
  }

  // STEP 4: Positive Probes — Every Active Key Must Return 200
  console.log(`\n[4/5] Probing Live /api/v1/verify with Active Key Classes...`);
  for (let i = 0; i < activeKeys.length; i++) {
    const key = activeKeys[i];
    const masked = maskKey(key);
    const res = await probeEndpoint('/api/v1/verify', 'POST', key, probePayload);

    if (res.ok) {
      const verdict = res.json?.verdict || 'OK';
      console.log(`  ✓ Active Key [${i + 1}/${activeKeys.length}] (${masked}) -> HTTP ${res.status} [${verdict}]`);
    } else {
      console.error(`  ❌ Active Key [${i + 1}/${activeKeys.length}] (${masked}) FAILED with HTTP ${res.status}!`);
      if (res.is401) {
        console.error(`     CRITICAL: Active allow-listed key rejected with 401 Unauthorized.`);
      }
      failureCount++;
    }
  }

  // STEP 5: Negative Probes — Arbitrary Junk & Known Burned Keys Must Return 401
  console.log(`\n[5/5] Negative Security Assertions (Fail-Closed Verification)...`);
  const junkRes = await probeEndpoint('/api/v1/verify', 'POST', 'invalid_junk_bearer_' + Date.now(), probePayload);
  if (junkRes.is401) {
    console.log(`  ✓ Arbitrary junk bearer correctly rejected with 401 (${junkRes.status})`);
  } else {
    console.error(`  ❌ Auth bypass detected! Junk bearer returned HTTP ${junkRes.status}`);
    failureCount++;
  }

  const burnedSovRes = await probeEndpoint('/api/v1/verify', 'POST', 'ef_live_default_sovereign_gate_key', probePayload);
  if (burnedSovRes.is401) {
    console.log(`  ✓ Burned sovereign gate key correctly rejected with 401 (${burnedSovRes.status})`);
  } else {
    console.error(`  ❌ F-9 Regression! Burned sovereign key returned HTTP ${burnedSovRes.status}`);
    failureCount++;
  }

  console.log('\n' + '='.repeat(75));

  if (failureCount > 0) {
    console.error(`❌ POST-DEPLOY AUTH SMOKE TEST FAILED: ${failureCount} failure(s) detected.`);
    console.error('DEPLOY STATUS: REJECTED / FAILED');
    process.exit(1);
  } else {
    // Update baseline snapshot with the current active keys ONLY
    try {
      const updatedSnapshot = {
        version: 2,
        description: "EthersFlow Allow-List Durability Snapshot (Floor check only, does NOT add to active set)",
        required_classes: ["prod", "qa"],
        min_classes: 2,
        keys: activeKeys,
        last_updated: new Date().toISOString()
      };
      fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(updatedSnapshot, null, 2), 'utf8');
      console.log(`  ✓ Allow-list snapshot locked with ${activeKeys.length} active keys.`);
    } catch (e) {
      console.warn(`  ⚠️ Could not update snapshot file: ${e.message}`);
    }

    console.log('✅ ALL POST-DEPLOY AUTH SMOKE & ROTATION CHECKS PASSED.');
    console.log('DEPLOY STATUS: COMPLETE & VERIFIED');
    process.exit(0);
  }
}

runSmokeTest().catch(err => {
  console.error('Fatal smoke test runner error:', err);
  process.exit(1);
});
