#!/usr/bin/env node
/**
 * R90 Bundle History Stamper (§6)
 * ===============================
 * Packs the exact published jwks-history.json (named jwks_history.json at zip root)
 * and jwks_history.sha256 into an r90_bundle.zip archive, appends the exact §6 README
 * verification line, and outputs the new bundle SHA-256 so the published zip hash is
 * updated atomically.
 *
 * Usage:
 *   node scripts/stamp_r90_bundle_history.mjs --bundle /path/to/r90_bundle.zip [--out /path/to/r90_bundle_v2.zip]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
let bundlePath = '';
let outPath = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--bundle' && args[i + 1]) bundlePath = path.resolve(args[++i]);
  else if (args[i] === '--out' && args[i + 1]) outPath = path.resolve(args[++i]);
}

const historySrc = path.join(process.cwd(), 'public', '.well-known', 'jwks-history.json');
const shaSrc = path.join(process.cwd(), 'public', '.well-known', 'jwks_history.sha256');

const historyBytes = fs.readFileSync(historySrc);
const shaBytes = fs.readFileSync(shaSrc);
const historyDoc = JSON.parse(historyBytes.toString('utf8'));
const fileHash = crypto.createHash('sha256').update(historyBytes).digest('hex');

const summaryParts = historyDoc.keys.map((k) => `${k.kid.replace(/^ef_attest_/, '')} ${k.key_state}`);
const readmeLine = `Key history snapshot: jwks_history.json — sha256 ${fileHash}, digest ${historyDoc.digest}, ${historyDoc.keys.length} keys (${summaryParts.join(', ')} at time of build). Verify with: sha256sum -c jwks_history.sha256`;

if (!bundlePath) {
  console.log('Exact §6 bundle README line:');
  console.log(readmeLine);
  console.log('\nProvide --bundle /path/to/r90_bundle.zip to stamp jwks_history.json and jwks_history.sha256 into the archive.');
  process.exit(0);
}

if (!fs.existsSync(bundlePath)) {
  console.error(`Bundle archive not found: ${bundlePath}`);
  process.exit(1);
}

const targetZip = outPath || bundlePath;
if (targetZip !== bundlePath) {
  fs.copyFileSync(bundlePath, targetZip);
}

const pyScript = `
import sys, zipfile
zip_path, hist_path, sha_path, readme_line = sys.argv[1:5]
with open(hist_path, "rb") as f: hist_bytes = f.read()
with open(sha_path, "rb") as f: sha_bytes = f.read()

tmp_zip = zip_path + ".tmp"
with zipfile.ZipFile(zip_path, "r") as zin, zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zout:
    readme_written = False
    for item in zin.infolist():
        if item.filename in ("jwks_history.json", "jwks_history.sha256"):
            continue
        data = zin.read(item.filename)
        if item.filename == "README.md":
            text = data.decode("utf-8")
            if "Key history snapshot: jwks_history.json" not in text:
                if not text.endswith("\\n"):
                    text += "\\n"
                text += "\\n" + readme_line + "\\n"
            data = text.encode("utf-8")
            readme_written = True
        zout.writestr(item, data)
    if not readme_written:
        zout.writestr("README.md", readme_line + "\\n")
    zout.writestr("jwks_history.json", hist_bytes)
    zout.writestr("jwks_history.sha256", sha_bytes)
import os
os.replace(tmp_zip, zip_path)
`;

execFileSync('python3', ['-c', pyScript, targetZip, historySrc, shaSrc, readmeLine], { stdio: 'inherit' });

const newZipSha = crypto.createHash('sha256').update(fs.readFileSync(targetZip)).digest('hex');
console.log(JSON.stringify({
  ok: true,
  bundle: targetZip,
  bundle_sha256: newZipSha,
  jwks_history_sha256: fileHash,
  jwks_history_digest: historyDoc.digest,
  readme_line: readmeLine
}, null, 2));
