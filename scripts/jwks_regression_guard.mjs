#!/usr/bin/env node
/**
 * EthersFlow JWKS v2 Regression Guard (§13.7 + §3.7)
 * ==================================================
 * Runs 10 assertions against a live or locally booted gateway:
 *   [1/10]  jwks-history.json 200 application/json + stable ETag
 *   [2/10]  Recomputed canonical digest matches published digest
 *   [3/10]  Published jwks_history.sha256 matches served bytes
 *   [4/10]  Exactly 1 active signing key
 *   [5/10]  kid set is a superset of jwks-v2/created_at_snapshot.json
 *   [6/10]  Every previously published created_at is unchanged
 *   [7/10]  POST/PUT/DELETE return 405 and Access-Control-Allow-Methods === "GET, HEAD" on all 4 well-known routes
 *   [8/10]  Corrupted payload_hash rejected with verified=false, error=PAYLOAD_HASH_MISMATCH
 *   [9/10]  Golden receipt verified end-to-end (API + offline efverify.py)
 *   [10/10] Golden receipt with flipped .verdict (APPROVED -> BLOCKED) rejected with verified=false, error=BINDING_MISMATCH
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { computeHistoryDigest } from '../lib/jwks_v2.mjs';

const argv = process.argv.slice(2);
let baseUrl = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--base-url' && argv[i + 1]) {
    baseUrl = argv[++i].replace(/\/+$/, '');
  } else if (argv[i].startsWith('--base-url=')) {
    baseUrl = argv[i].slice('--base-url='.length).replace(/\/+$/, '');
  }
}

const snapshotPath = path.resolve(process.cwd(), 'jwks-v2', 'created_at_snapshot.json');
const goldenPath = path.resolve(process.cwd(), 'jwks-v2', 'golden_receipt.json');

function bootLocalServer(port) {
  return spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore'
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}/api/health`);
}

async function runGuard(targetBaseUrl) {
  console.log(`[JWKS Regression Guard §13.7 + §3.7] Target: ${targetBaseUrl}`);

  // Assertion 1: jwks-history.json 200 application/json + stable ETag
  const histRes1 = await fetch(`${targetBaseUrl}/.well-known/jwks-history.json`);
  assert.equal(histRes1.status, 200, `Expected 200 on jwks-history.json, got ${histRes1.status}`);
  const ct = (histRes1.headers.get('content-type') || '').toLowerCase();
  assert.ok(ct.includes('application/json'), `Expected application/json, got ${ct}`);
  const etag1 = histRes1.headers.get('etag');
  const histBytes = Buffer.from(await histRes1.arrayBuffer());
  const histRes2 = await fetch(`${targetBaseUrl}/.well-known/jwks-history.json`);
  const etag2 = histRes2.headers.get('etag');
  assert.ok(etag1 && etag1 === etag2, `ETag missing or unstable: ${etag1} vs ${etag2}`);
  console.log(`  [1/10] PASS: jwks-history.json 200 application/json; stable ETag ${etag1}`);

  // Assertion 2: Recomputed canonical digest matches published digest
  const histJson = JSON.parse(histBytes.toString('utf8'));
  const recomputedDigest = computeHistoryDigest(histJson);
  assert.equal(histJson.digest, recomputedDigest, `Digest mismatch: ${histJson.digest} vs ${recomputedDigest}`);
  console.log(`  [2/10] PASS: Recomputed digest matches ${recomputedDigest}`);

  // Assertion 3: Published jwks_history.sha256 matches served bytes
  const shaRes = await fetch(`${targetBaseUrl}/.well-known/jwks_history.sha256`);
  assert.equal(shaRes.status, 200, `Expected 200 on jwks_history.sha256, got ${shaRes.status}`);
  const shaText = (await shaRes.text()).trim();
  const publishedSha = shaText.split(/\s+/)[0].toLowerCase();
  const actualSha = crypto.createHash('sha256').update(histBytes).digest('hex');
  assert.equal(publishedSha, actualSha, `jwks_history.sha256 (${publishedSha}) != sha256(served bytes) (${actualSha})`);
  console.log(`  [3/10] PASS: Published jwks_history.sha256 matches served bytes (${actualSha})`);

  // Assertion 4: Exactly 1 active key
  const activeKeys = (histJson.keys || []).filter(k => k.key_state === 'active');
  assert.equal(activeKeys.length, 1, `Expected exactly 1 active key, found ${activeKeys.length}`);
  console.log(`  [4/10] PASS: Exactly 1 active key (${activeKeys[0].kid})`);

  // Assertion 5 & 6: kid set superset + immutable created_at timestamps
  const baselineSnapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const byKid = new Map((histJson.keys || []).map(k => [k.kid, k]));
  for (const kid of Object.keys(baselineSnapshot)) {
    assert.ok(byKid.has(kid), `Missing baseline kid ${kid} in jwks-history.json`);
  }
  console.log(`  [5/10] PASS: kid set (${byKid.size} keys) is a superset of baseline snapshot (${Object.keys(baselineSnapshot).length} keys)`);

  for (const [kid, expectedCreatedAt] of Object.entries(baselineSnapshot)) {
    const actualCreatedAt = byKid.get(kid)?.created_at;
    assert.equal(actualCreatedAt, expectedCreatedAt, `created_at changed for ${kid}: ${actualCreatedAt} != ${expectedCreatedAt}`);
  }
  console.log(`  [6/10] PASS: Every previously published created_at is unchanged`);

  // Assertion 7: POST/PUT/DELETE return 405 and Access-Control-Allow-Methods === "GET, HEAD"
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
  console.log(`  [7/10] PASS: POST/PUT/DELETE return 405 and Access-Control-Allow-Methods is strictly "GET, HEAD" on all 4 well-known routes`);

  // Assertion 8: Negative payload_hash tamper test
  const goldenReceipt = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  const doctoredHash = structuredClone(goldenReceipt);
  doctoredHash.attestation.payload_hash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

  const negRes = await fetch(`${targetBaseUrl}/api/v1/verify-receipt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(doctoredHash)
  });
  assert.equal(negRes.status, 200);
  const negJson = await negRes.json();
  assert.equal(negJson.verified, false, 'C1 FAIL: doctored payload_hash returned verified=true');
  assert.equal(negJson.error, 'PAYLOAD_HASH_MISMATCH', `Expected PAYLOAD_HASH_MISMATCH, got ${negJson.error}`);
  console.log(`  [8/10] PASS: Corrupted payload_hash rejected with verified=false, error=PAYLOAD_HASH_MISMATCH`);

  // Assertion 9: Golden receipt verified end-to-end (API + offline efverify.py)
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

  const pyOut = execFileSync('python3', ['efverify.py', 'verify-file', goldenPath], {
    cwd: process.cwd(),
    env: { ...process.env, ETHERSFLOW_BASE_URL: targetBaseUrl },
    encoding: 'utf8'
  });
  // The verifier's success line is cosmetic (was "PASS:", now "VALID —"); execFileSync already
  // throws on a non-zero exit, so assert on the claim that cannot drift.
  assert.match(pyOut, /Verdict signature and all bound fields VERIFIED/);
  console.log(`  [9/10] PASS: Golden receipt verified end-to-end (API + offline efverify.py, matched_by=${posJson.matched_by})`);

  // Assertion 10 (§3.7): Flipped .verdict on golden receipt must fail closed with BINDING_MISMATCH
  const flippedVerdict = structuredClone(goldenReceipt);
  flippedVerdict.verdict = 'BLOCKED';
  for (const verifyPath of ['/api/v1/verify-receipt', '/api/v1/verify-attestation']) {
    const flipRes = await fetch(`${targetBaseUrl}${verifyPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(flippedVerdict)
    });
    assert.equal(flipRes.status, 200, `Expected HTTP 200 on ${verifyPath}`);
    const flipJson = await flipRes.json();
    assert.equal(flipJson.verified, false, `§3.7 FAIL: flipped .verdict returned verified=true on ${verifyPath}`);
    assert.equal(flipJson.error, 'BINDING_MISMATCH', `Expected BINDING_MISMATCH on ${verifyPath}, got ${flipJson.error}`);
    assert.ok(
      Array.isArray(flipJson.mismatches) && flipJson.mismatches.some(m => m.field === 'verdict' && m.signed === 'APPROVED' && m.document === 'BLOCKED'),
      `Expected verdict mismatch entry in mismatches[], got ${JSON.stringify(flipJson.mismatches)}`
    );
  }
  console.log(`  [10/10] PASS: Flipped .verdict (APPROVED -> BLOCKED) rejected with verified=false, error=BINDING_MISMATCH on both verify routes`);

  console.log('\n=== JWKS V2 REGRESSION GUARD (§13.7 + §3.7): ALL 10 ASSERTIONS PASSED ===');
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
    srv.kill('SIGTERM');
  }
}

main().catch((err) => {
  const rawMsg = (err && (err.message || String(err))) || 'Unknown error';
  const firstLine = rawMsg.split(/\r?\n/)[0];
  const ghaEscaped = rawMsg.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.error(`::error title=JWKS Regression Guard Failed::${ghaEscaped}`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      fs.appendFileSync(summaryPath, `### JWKS v2 Regression Guard Failed\n\n- **Error**: \`${firstLine.replace(/`/g, "'")}\`\n\n\`\`\`\n${rawMsg}\n\`\`\`\n`);
    } catch {}
  }
  console.error('JWKS REGRESSION GUARD FAILED:', err);
  process.exit(1);
});
