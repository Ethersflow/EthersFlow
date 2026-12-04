#!/usr/bin/env node
/**
 * EthersFlow JWKS v2 Regression Guard (§13.7)
 * ===========================================
 * Runs all 9 mandatory regression assertions against a target URL (nightly production)
 * or a locally booted gateway instance (CI push/PR):
 *
 *   1. GET /.well-known/jwks-history.json -> 200, application/json; two reads return identical ETag.
 *   2. Recomputed §2.4 digest equals document .digest.
 *   3. Published /.well-known/jwks_history.sha256 equals SHA-256 of served bytes.
 *   4. Exactly one active key.
 *   5. kid set is a superset of jwks-v2/created_at_snapshot.json (history never shrinks).
 *   6. Every created_at is unchanged from jwks-v2/created_at_snapshot.json for all prior keys.
 *   7. POST / PUT / DELETE on all four well-known routes -> 405, and Access-Control-Allow-Methods === "GET, HEAD".
 *   8. Negative receipt test (§13.1 corrupted payload_hash) -> verified: false, error: "PAYLOAD_HASH_MISMATCH".
 *   9. Stored golden receipt (jwks-v2/golden_receipt.json) -> verified: true end-to-end against live history.
 *
 * Usage:
 *   node scripts/jwks_regression_guard.mjs                           # boots local gateway on ephemeral port
 *   node scripts/jwks_regression_guard.mjs --base-url https://www.ethersflow.com
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { computeHistoryDigest } from '../lib/jwks_v2.mjs';

const args = process.argv.slice(2);
let baseUrl = '';
let snapshotPath = path.join(process.cwd(), 'jwks-v2', 'created_at_snapshot.json');
let goldenPath = path.join(process.cwd(), 'jwks-v2', 'golden_receipt.json');

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base-url' && args[i + 1]) baseUrl = args[++i].replace(/\/+$/, '');
  else if (args[i] === '--snapshot' && args[i + 1]) snapshotPath = path.resolve(args[++i]);
  else if (args[i] === '--golden' && args[i + 1]) goldenPath = path.resolve(args[++i]);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForHealth(url, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}/api/health`);
}

function bootLocalServer(port) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ETHERSFLOW_DISABLE_FIRESTORE_REST: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return {
    child,
    getStderr: () => stderr,
    stop: async () => {
      if (!child.killed) {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  };
}

async function runGuard(targetBaseUrl) {
  console.log(`[JWKS Regression Guard §13.7] Target: ${targetBaseUrl}`);

  // Assertion 1: GET /.well-known/jwks-history.json -> 200, application/json; two reads share identical ETag
  const r1 = await fetch(`${targetBaseUrl}/.well-known/jwks-history.json`);
  const r2 = await fetch(`${targetBaseUrl}/.well-known/jwks-history.json`);
  assert.equal(r1.status, 200, `Expected 200 on jwks-history.json, got ${r1.status}`);
  assert.equal(r2.status, 200, `Expected 200 on second jwks-history.json read, got ${r2.status}`);
  assert.match(r1.headers.get('content-type') || '', /^application\/json/i);
  const etag1 = r1.headers.get('etag');
  const etag2 = r2.headers.get('etag');
  assert.ok(etag1 && etag1 === etag2, `ETag mismatch across reads: ${etag1} vs ${etag2}`);
  const histBuf = Buffer.from(await r1.arrayBuffer());
  const histDoc = JSON.parse(histBuf.toString('utf8'));
  assert.equal(histDoc.schema_version, 1);
  console.log(`  [1/9] PASS: jwks-history.json 200 application/json; stable ETag ${etag1}`);

  // Assertion 2: Recomputed §2.4 digest equals document .digest
  const computedDigest = computeHistoryDigest(histDoc);
  assert.equal(computedDigest, histDoc.digest, `Digest mismatch: computed ${computedDigest} != ${histDoc.digest}`);
  console.log(`  [2/9] PASS: Recomputed digest matches ${histDoc.digest}`);

  // Assertion 3: Published jwks_history.sha256 equals SHA-256 of served bytes
  const shaRes = await fetch(`${targetBaseUrl}/.well-known/jwks_history.sha256`);
  assert.equal(shaRes.status, 200);
  assert.match(shaRes.headers.get('content-type') || '', /^text\/plain/i);
  const shaText = (await shaRes.text()).trim();
  const servedHash = sha256Hex(histBuf);
  assert.equal(shaText.split(/\s+/)[0], servedHash, `Published sha256 mismatch: ${shaText} vs ${servedHash}`);
  console.log(`  [3/9] PASS: Published jwks_history.sha256 matches served bytes (${servedHash})`);

  // Assertion 4: Exactly one active key
  const activeKeys = histDoc.keys.filter((k) => k.key_state === 'active');
  assert.equal(activeKeys.length, 1, `Expected exactly 1 active key, found ${activeKeys.length}`);
  console.log(`  [4/9] PASS: Exactly 1 active key (${activeKeys[0].kid})`);

  // Assertions 5 & 6: kid superset & immutable created_at against committed snapshot
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const servedByKid = new Map(histDoc.keys.map((k) => [k.kid, k]));
  for (const [prevKid, prevCreatedAt] of Object.entries(snapshot)) {
    assert.ok(servedByKid.has(prevKid), `History shrank: missing previously published kid "${prevKid}"`);
    const cur = servedByKid.get(prevKid);
    assert.equal(
      cur.created_at,
      prevCreatedAt,
      `created_at mutated for "${prevKid}": expected ${prevCreatedAt}, got ${cur.created_at}`
    );
  }
  console.log(`  [5/9] PASS: kid set (${histDoc.keys.length} keys) is a superset of baseline snapshot (${Object.keys(snapshot).length} keys)`);
  console.log(`  [6/9] PASS: Every previously published created_at is unchanged`);

  // Assertion 7 (+ C3): POST / PUT / DELETE -> 405 & Access-Control-Allow-Methods === "GET, HEAD"
  const wellKnownRoutes = [
    '/.well-known/jwks.json',
    '/.well-known/attestation.json',
    '/.well-known/jwks-history.json',
    '/.well-known/jwks_history.sha256'
  ];
  for (const route of wellKnownRoutes) {
    const getRes = await fetch(`${targetBaseUrl}${route}`);
    assert.equal(getRes.status, 200, `Expected 200 GET on ${route}`);
    assert.equal(
      getRes.headers.get('access-control-allow-methods'),
      'GET, HEAD',
      `C3 FAIL: ${route} advertised "${getRes.headers.get('access-control-allow-methods')}" instead of "GET, HEAD"`
    );
    const optRes = await fetch(`${targetBaseUrl}${route}`, { method: 'OPTIONS' });
    assert.equal(
      optRes.headers.get('access-control-allow-methods'),
      'GET, HEAD',
      `C3 FAIL on OPTIONS ${route}`
    );
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const mRes = await fetch(`${targetBaseUrl}${route}`, { method });
      assert.equal(mRes.status, 405, `Expected 405 for ${method} ${route}, got ${mRes.status}`);
      assert.equal(
        mRes.headers.get('access-control-allow-methods'),
        'GET, HEAD',
        `C3 FAIL on 405 ${method} ${route}`
      );
    }
  }
  console.log(`  [7/9] PASS: POST/PUT/DELETE return 405 and Access-Control-Allow-Methods is strictly "GET, HEAD" on all 4 well-known routes`);

  // Assertion 8 & 9: Negative payload_hash tamper test + Golden receipt end-to-end verification
  const goldenReceipt = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  const doctored = structuredClone(goldenReceipt);
  doctored.attestation.payload_hash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

  const negRes = await fetch(`${targetBaseUrl}/api/v1/verify-receipt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(doctored)
  });
  assert.equal(negRes.status, 200);
  const negJson = await negRes.json();
  assert.equal(negJson.verified, false, 'C1 FAIL: doctored payload_hash returned verified=true');
  assert.equal(negJson.error, 'PAYLOAD_HASH_MISMATCH', `Expected PAYLOAD_HASH_MISMATCH, got ${negJson.error}`);
  console.log(`  [8/9] PASS: Corrupted payload_hash rejected with verified=false, error=PAYLOAD_HASH_MISMATCH`);

  const posRes = await fetch(`${targetBaseUrl}/api/v1/verify-receipt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(goldenReceipt)
  });
  assert.equal(posRes.status, 200);
  const posJson = await posRes.json();
  assert.equal(posJson.verified, true, `Golden receipt failed verification: ${JSON.stringify(posJson)}`);
  assert.equal(posJson.error, null);
  assert.equal(posJson.matched_by, 'signing_key_fingerprint');

  // Offline CLI check via efverify.py against live history
  const pyOut = execFileSync('python3', ['efverify.py', 'verify-file', goldenPath], {
    cwd: process.cwd(),
    env: { ...process.env, ETHERSFLOW_BASE_URL: targetBaseUrl },
    encoding: 'utf8'
  });
  assert.match(pyOut, /PASS: Verdict signature and all bound fields VERIFIED/);
  console.log(`  [9/9] PASS: Golden receipt verified end-to-end (API + offline efverify.py, matched_by=${posJson.matched_by})`);

  console.log('\n=== JWKS V2 REGRESSION GUARD (§13.7): ALL 9 ASSERTIONS PASSED ===');
}

async function main() {
  if (baseUrl) {
    await runGuard(baseUrl);
    return;
  }
  const port = 3465;
  const localUrl = `http://127.0.0.1:${port}`;
  const srv = bootLocalServer(port);
  try {
    await waitForHealth(localUrl);
    await runGuard(localUrl);
  } finally {
    await srv.stop();
  }
}

main().catch((err) => {
  console.error('JWKS REGRESSION GUARD FAILED:', err);
  process.exit(1);
});
