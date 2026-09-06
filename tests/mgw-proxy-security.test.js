import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'vendor', 'mgw_proxy.py');
const TOKEN_ENV = 'LOCAL_LLM_GATEWAY_MGW_TOKEN';
const TOKEN_HEADER = 'X-Local-LLM-Gateway-MGW-Token';

function findPython() {
  const candidates = process.platform === 'win32'
    ? [{ command: 'python', prefix: [] }, { command: 'py', prefix: ['-3'] }]
    : [{ command: 'python3', prefix: [] }, { command: 'python', prefix: [] }];
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, [...candidate.prefix, '--version'], { stdio: 'ignore' });
    if (result.status === 0) return candidate;
  }
  return null;
}

async function reservePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForSidecar(port) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__mgw_ping`, {
        signal: AbortSignal.timeout(250),
      });
      if (response.status === 403 || response.status === 200) return;
    } catch {
      // The Python listener may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('temporary mgw sidecar did not start');
}

test('Merge sidecar 哨兵必须验证当前网关 token', async (t) => {
  if (!fs.existsSync(SCRIPT)) return t.skip('vendor sidecar script missing');
  const python = findPython();
  if (!python) return t.skip('Python interpreter unavailable');

  const port = await reservePort();
  const token = crypto.randomBytes(32).toString('hex');
  const child = spawn(python.command, [...python.prefix, SCRIPT, String(port)], {
    cwd: ROOT,
    env: { ...process.env, [TOKEN_ENV]: token },
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });

  try {
    await waitForSidecar(port);

    const withoutToken = await fetch(`http://127.0.0.1:${port}/__mgw_ping`);
    assert.equal(withoutToken.status, 403);

    const wrongToken = await fetch(`http://127.0.0.1:${port}/__mgw_ping`, {
      headers: { [TOKEN_HEADER]: 'wrong-token' },
    });
    assert.equal(wrongToken.status, 403);

    const correctToken = await fetch(`http://127.0.0.1:${port}/__mgw_ping`, {
      headers: { [TOKEN_HEADER]: token },
    });
    assert.equal(correctToken.status, 200);
    assert.equal(await correctToken.text(), 'mgw-proxy-ok');
  } finally {
    if (!child.killed) child.kill();
  }
});
