import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const readScript = (name) => fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');

test('分流启动入口清除 Node 代理并设置 Merge 专用代理', () => {
  const source = readScript('start-with-proxy.ps1');

  assert.match(source, /\[switch\]\$DirectUpstreams/);
  assert.match(source, /\$env:LOCAL_LLM_GATEWAY_MGW_PROXY = \$Proxy/);
  assert.match(source, /foreach \(\$name in @\('HTTP_PROXY', 'HTTPS_PROXY'\)\)/);
  assert.match(source, /Remove-Item "Env:\$name"/);
  assert.match(source, /Remove-Item Env:NODE_USE_ENV_PROXY/);
  assert.match(source, /\$env:LOCAL_LLM_GATEWAY_NETWORK_MODE = 'split'/);
});

test('后台重启将 DirectUpstreams 传给 Worker 和 launcher', () => {
  const source = readScript('restart-background.ps1');
  const occurrences = source.match(/if \(\$DirectUpstreams\) \{ \$\w+Args \+= '-DirectUpstreams' \}/g) || [];

  assert.equal(occurrences.length, 2);
});

test('底层启动脚本校验 split 和 proxy-all 两种网络模式', () => {
  for (const name of ['start.ps1', 'start-background.ps1']) {
    const source = readScript(name);
    assert.match(source, /LOCAL_LLM_GATEWAY_NETWORK_MODE -eq 'split'/, name);
    assert.match(source, /LOCAL_LLM_GATEWAY_NETWORK_MODE -ne 'proxy-all'/, name);
    assert.match(source, /LOCAL_LLM_GATEWAY_MGW_PROXY/, name);
  }
});
