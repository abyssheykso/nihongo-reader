import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const match = html.match(/<script\s+type=["']module["']\s*>([\s\S]*?)<\/script>/i);
if (!match) throw new Error('Could not find the application module script.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nihongo-reader-check-'));
const file = path.join(dir, 'app.mjs');
try {
  fs.writeFileSync(file, match[1], 'utf8');
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
  console.log('Frontend module syntax: OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
