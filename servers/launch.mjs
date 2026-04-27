#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const nodeModules = join(__dirname, 'node_modules');

if (!existsSync(nodeModules)) {
  execSync('npm install --silent', { cwd: __dirname, stdio: ['pipe', 'pipe', 'inherit'] });
}

await import(join(__dirname, 'whiteboard.js'));
