import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, saveConfig, CONFIG_PATH } from './config/loader.js';
import { HealthStore } from './core/health.js';
import { LogRing } from './core/logger.js';
import { createV1Router } from './routes/v1.js';
import { createAdminRouter } from './routes/admin.js';
import { localAuth } from './middleware/auth.js';
import { ROOT } from './config/loader.js';

// 创建应用实例。app.cfg / app.health / app.logs 是三个可变运行态。
// admin 路由必须调用 app.saveConfig()（而不是直接 import saveConfig）来落盘，
// 这样测试传入 configPath 指向临时文件时，写入也会落在同一个隔离路径，
// 不会碰到真实的 config/providers.json。
export function createApp(cfgOverride, { configPath = CONFIG_PATH } = {}) {
  const cfg = cfgOverride || loadConfig(configPath);
  const health = new HealthStore({
    cooldownErrorMs: cfg.gateway.cooldown_error_ms,
    cooldownAuthMs: cfg.gateway.cooldown_auth_ms,
  });
  const logs = new LogRing(cfg.gateway.max_log_entries);

  const app = express();
  app.cfg = cfg;
  app.health = health;
  app.logs = logs;
  app.configPath = configPath;
  app.saveConfig = () => saveConfig(app.cfg, configPath);

  app.use(express.json({ limit: '25mb' }));

  // /api/ping 特意放在鉴权中间件之前：前端面板需要在还没填/填错本地 key 时
  // 也能判断"网关进程是否在线"，这条路由不暴露任何配置或凭据。
  app.get('/api/ping', (req, res) => res.json({ ok: true, name: 'local-llm-gateway' }));

  // /v1/* 是客户端真正调用的三种协议入口，需要本地鉴权
  app.use('/v1', localAuth(cfg), createV1Router(app));

  // /api/* 是管理面板用的，同样受本地鉴权保护（避免局域网内被扫到直接改配置）
  app.use('/api', localAuth(cfg), createAdminRouter(app));

  // 静态前端（ui 构建产物），不存在时给出提示而不是 500
  const uiDist = path.join(ROOT, 'ui', 'dist');
  if (fs.existsSync(uiDist)) {
    app.use(express.static(uiDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/v1') || req.path.startsWith('/api')) return next();
      res.sendFile(path.join(uiDist, 'index.html'));
    });
  } else {
    app.get('/', (req, res) => {
      res.type('text/plain').send('local-llm-gateway 正在运行。前端未构建：请先 `npm --prefix ui install && npm --prefix ui run build`。');
    });
  }

  // 兜底错误处理，避免未捕获异常直接把进程带崩且不给客户端任何响应。
  // 尊重 err.status：body-parser 对畸形 JSON 给的是 400，硬编码 500 会让客户端
  // 以为是网关自己坏了。同时 4xx 才回显 message（客户端自己的请求问题），
  // 5xx 只给通用文案，避免把内部实现细节透出去。
  app.use((err, req, res, next) => {
    const status = err?.status || err?.statusCode || 500;
    if (status >= 500) console.error('[unhandled]', err);
    if (res.headersSent) return res.end();
    res.status(status).json({
      error: {
        type: status >= 500 ? 'internal_error' : (err?.type || 'bad_request'),
        message: status >= 500 ? '网关内部错误，请查看服务端日志' : String(err?.message || err),
      },
    });
  });

  return app;
}
