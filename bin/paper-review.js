#!/usr/bin/env node
// `paper-review` command: starts the app (after `npm link`).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(electron, [appDir], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
