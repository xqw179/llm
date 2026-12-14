import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'vendor', 'python_egress.py');
const TOKEN_ENV = 'LOCAL_LLM_GATEWAY_EGRESS_TOKEN';
const TOKEN_HEADER = 'X-Local-LLM-Gateway-Egress-Token';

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

// 并发跑全部测试文件时 CPU 被抢，Python 冷启动（解释器 + 依赖 import）会明显
// 变慢；原来的 40×50ms 窗口经常不够，表现为偶发的 "did not start"。这里把
// 窗口放宽到约 15 秒，并在子进程提前退出时立刻失败——那种情况等再久也没用。
async function waitForSidecar(port, child) {
  for (let i = 0; i < 150; i += 1) {
    if (child && child.exitCode != null) {
      throw new Error(`temporary python egress sidecar exited before listening (code=${child.exitCode})`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__python_egress_ping`, {
        signal: AbortSignal.timeout(250),
      });
      if (response.status === 403 || response.status === 200) return;
    } catch {
      // The Python listener may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`temporary python egress sidecar did not start on port ${port}`);
}

test('Python 出口哨兵必须验证当前网关 token', async (t) => {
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
    await waitForSidecar(port, child);

    const withoutToken = await fetch(`http://127.0.0.1:${port}/__python_egress_ping`);
    assert.equal(withoutToken.status, 403);

    const wrongToken = await fetch(`http://127.0.0.1:${port}/__python_egress_ping`, {
      headers: { [TOKEN_HEADER]: 'wrong-token' },
    });
    assert.equal(wrongToken.status, 403);

    const correctToken = await fetch(`http://127.0.0.1:${port}/__python_egress_ping`, {
      headers: { [TOKEN_HEADER]: token },
    });
    assert.equal(correctToken.status, 200);
    assert.equal(await correctToken.text(), 'python-egress-ok');
  } finally {
    if (!child.killed) child.kill();
  }
});
