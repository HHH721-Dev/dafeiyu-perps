#!/usr/bin/env node
// Checks this folder for anything that must never be committed: real .env files,
// key-looking literals, private keys, and a PREDICTED.json that is still a placeholder.
//   node scripts/secret-scan.mjs          scan
//   node scripts/secret-scan.mjs --staged also list scanned file count
// Exit code 1 when something is found. Read-only.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIRS = new Set(['.git', 'node_modules', '.state', 'dist', 'coverage']);
const ALLOW_FILES = new Set(['.env.example', '.makefun/owner.example.json', 'scripts/secret-scan.mjs']);
const PATTERNS = [
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'bearer token literal', re: /Bearer\s+[A-Za-z0-9._~+/=-]{24,}/ },
  { name: 'secret-looking assignment', re: /\b(CT_API_KEY|API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{20,}/ },
  { name: 'long hex/base64 key literal', re: /\b(sk|pk|ct|key)[_-][A-Za-z0-9]{24,}\b/i },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      const rel = relative(ROOT, join(dir, entry.name)).split('\\').join('/');
      if (rel.endsWith('.lock') || rel.endsWith('.log')) continue;
      out.push(rel);
    }
  }
  return out;
}

const findings = [];
const files = walk(ROOT);
for (const rel of files) {
  const name = basename(rel);
  if ((name === '.env' || name.startsWith('.env.')) && !ALLOW_FILES.has(rel)) {
    findings.push(`${rel}: real env file inside the repository (keep it outside, e.g. ~/.config/perps-bot.env)`);
    continue;
  }
  if (ALLOW_FILES.has(rel)) continue;
  let text = '';
  try {
    if (statSync(join(ROOT, rel)).size > 2_000_000) continue;
    text = readFileSync(join(ROOT, rel), 'utf8');
  } catch {
    continue;
  }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    for (const { name: label, re } of PATTERNS) {
      if (re.test(lines[i])) findings.push(`${rel}:${i + 1}: ${label}`);
    }
  }
  if (rel === 'PREDICTED.json' && (/<[^>\n]+>|PLACEHOLDER/i.test(text) || !text.includes('"receipt"'))) {
    findings.push('PREDICTED.json: still the placeholder; run node node/bind.mjs before committing');
  }
}

if (findings.length === 0) {
  console.log(`secret scan clean: ${files.length} files checked`);
  process.exit(0);
}
console.error('secret scan found problems:');
for (const f of findings) console.error(`  - ${f}`);
process.exit(1);
