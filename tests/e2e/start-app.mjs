import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../server/src/app.js';

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

export async function startE2EApp(gatewayPort = 0) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-e2e-'));
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'demo-model' }, { id: 'new-upstream-model' }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch {}
        res.end(JSON.stringify({
          id: 'chatcmpl-e2e',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'demo-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'E2E OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      });
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const upstreamPort = await listen(upstream);
  const configPath = path.join(tempDir, 'providers.json');
  const cfg = {
  gateway: {
    host: '127.0.0.1',
    port: gatewayPort,
    local_api_key: 'e2e-local-key',
    admin_api_key: 'e2e-admin-key',
    request_timeout_ms: 5_000,
    body_idle_ms: 5_000,
    cooldown_error_ms: 100,
    cooldown_auth_ms: 100,
    max_log_entries: 100,
    routing_strategy: 'priority',
    routing_profile: 'balanced',
    routing_exploration_interval: 20,
    health_ewma_alpha: 0.2,
    catalog_auto_scan_enabled: false,
    catalog_scan_interval_minutes: 360,
    persistent_logs: false,
    max_log_file_bytes: 4096,
    log_retention: 2,
  },
  providers: [{
    id: 'demo',
    name: 'Demo Provider',
    type: 'openai-chat',
    base_url: `http://127.0.0.1:${upstreamPort}/v1`,
    api_key: 'e2e-provider-key',
    enabled: true,
    timeout_ms: 5_000,
    headers: {},
    paths: {},
  }],
  routes: {
    'demo-model': [{ provider_id: 'demo', priority: 1, enabled: true }],
  },
  };

  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  const app = createApp(cfg, {
    configPath,
    ledgerPath: path.join(tempDir, 'usage-ledger.json'),
    catalogPath: path.join(tempDir, 'model-catalog.json'),
    logPath: path.join(tempDir, 'gateway.jsonl'),
  });
  const gateway = http.createServer(app);
  const actualGatewayPort = await listen(gateway, gatewayPort);
  // port=0 由系统分配；在任何 UI 写操作前把实际端口同步到测试配置，避免
  // 保存 provider/route 后热重载把占位 0 判为非法。
  cfg.gateway.port = actualGatewayPort;
  app.saveConfig();

  return {
    baseURL: `http://127.0.0.1:${actualGatewayPort}`,
    close: async () => {
      app.catalogScheduler.stop();
      fs.unwatchFile(configPath);
      gateway.closeIdleConnections?.();
      upstream.closeIdleConnections?.();
      gateway.closeAllConnections?.();
      upstream.closeAllConnections?.();
      await Promise.all([
        new Promise((resolve) => gateway.close(resolve)),
        new Promise((resolve) => upstream.close(resolve)),
      ]);
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    },
  };
}
