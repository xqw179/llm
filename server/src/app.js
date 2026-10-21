import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { loadConfig, saveConfig, mergeConfigInPlace, CONFIG_PATH, ROOT } from './config/loader.js';
import { HealthStore } from './core/health.js';
import { LogRing } from './core/logger.js';
import { UsageLedger } from './core/usageLedger.js';
import { createV1Router } from './routes/v1.js';
import { createAdminRouter } from './routes/admin.js';
import { createCatalogRouter } from './routes/catalog.js';
import { createFingerprintRouter, createTargetResolver } from './routes/fingerprint.js';
import { createFingerprintRunner } from './core/fingerprint.js';
import { createAssistantRouter } from './routes/assistant.js';
import { createTaskRunner, sanitizeConfig, sliceLogs } from './core/assistant.js';
import { createModelCatalog } from './core/modelCatalog.js';
import { createModelCatalogScheduler } from './core/modelCatalogScheduler.js';
import { adminAuth, localAuth } from './middleware/auth.js';

// 创建应用实例。app.cfg / app.health / app.logs 是三个可变运行态。
// admin 路由必须调用 app.saveConfig()（而不是直接 import saveConfig）来落盘，
// 这样测试传入 configPath 指向临时文件时，写入也会落在同一个隔离路径，
// 不会碰到真实的 config/providers.json。
export function createApp(cfgOverride, { configPath = CONFIG_PATH, ledgerPath, catalogPath, logPath, healthPath, fingerprintRunsDir, fingerprintIndexPath, fingerprintEntry, assistantTaskDir, assistantCmd } = {}) {
  const cfg = cfgOverride || loadConfig(configPath);
  const persistentLogPath = logPath || path.join(ROOT, 'logs', 'gateway.jsonl');
  // 健康/冷却快照按配置文件派生：providers.json -> providers.health.json。
  // 不固定叫 health.json 是为了隔离——测试的临时配置常常落在同一个 os.tmpdir()
  // 下，固定文件名会让上一次运行的冷却状态泄漏到下一次，表现为"故障转移测试
  // 只在跑过一遍之后开始挂"。
  const healthFilePath = healthPath || `${configPath.replace(/\.json$/i, '')}.health.json`;
  const runsDir = fingerprintRunsDir || path.join(ROOT, 'logs', 'fingerprint');
  const indexPath = fingerprintIndexPath || path.join(ROOT, 'logs', 'fingerprint-runs.json');
  const taskDir = assistantTaskDir || path.join(ROOT, 'logs', 'assistant-tasks');
  const taskIndexPath = path.join(taskDir, 'index.json');
  const health = new HealthStore({
    cooldownErrorMs: cfg.gateway.cooldown_error_ms,
    cooldownAuthMs: cfg.gateway.cooldown_auth_ms,
    providerAuthCooldownMs: cfg.gateway.provider_auth_cooldown_ms,
    providerAuthMaxMs: cfg.gateway.provider_auth_max_ms,
    ewmaAlpha: cfg.gateway.health_ewma_alpha,
    failureThreshold: cfg.gateway.failure_threshold,
    persistPath: healthFilePath,
  });
  health.load();
  const logs = new LogRing(cfg.gateway.max_log_entries, {
    filePath: cfg.gateway.persistent_logs === true ? persistentLogPath : null,
    maxFileBytes: cfg.gateway.max_log_file_bytes,
    retention: cfg.gateway.log_retention,
  });

  const app = express();
  app.cfg = cfg;
  app.health = health;
  app.logs = logs;
  // token 用量总账：落盘跨重启累计（日志环是易失的，这里是面板用量卡的数据源）。
  // 测试可传临时 ledgerPath，避免 fake upstream 数据写进开发机的真实总账。
  app.ledger = new UsageLedger(ledgerPath || path.join(ROOT, 'logs', 'usage-ledger.json'));
  app.modelCatalog = createModelCatalog(catalogPath || path.join(ROOT, 'logs', 'model-catalog.json'));
  app.catalogScheduler = createModelCatalogScheduler({
    catalog: app.modelCatalog,
    providers: () => app.cfg.providers,
    config: () => app.cfg.gateway,
    onScan: ({ results, automatic }) => {
      const failed = (results || []).filter((item) => !item.ok).length;
      app.logs.add({
        type: 'catalog_scan', source: automatic ? 'scheduled' : 'manual',
        provider_count: results?.length || 0, failed_providers: failed,
        final_status: failed > 0 ? 207 : 200,
      });
    },
  });
  app.catalogScheduler.start();
  // 模型指纹检测：以子进程方式调用 CLI（lmfpd 只发布 CLI，无编程导出），
  // 结果落盘在 logs/fingerprint/ 并在索引里保留摘要。队列强制串行——检测很贵，
  // 并发跑会互相抢上游配额、把结果搅浑。测试可传临时目录避免污染开发机记录。
  app.fingerprint = createFingerprintRunner({
    runsDir,
    indexPath,
    resolveTarget: createTargetResolver(app),
    // 测试注入假 CLI 用；生产走 resolveFpdEntry() 解析真实安装位置。
    ...(fingerprintEntry ? { fpdEntry: fingerprintEntry } : {}),
  });
  // 网关助手：把脱敏后的网关状态交给外部 CLI agent 分析（只读）。
  // 关键约束在 core/assistant.js 里：任务跑在临时工作区，那里只有脱敏副本，
  // CLI 接触不到真实密钥；并且只开放 read 工具，不允许写文件或跑命令。
  app.assistant = createTaskRunner({
    taskDir,
    indexPath: taskIndexPath,
    logPath: persistentLogPath,
    ...(assistantCmd ? { resolveCmd: () => assistantCmd } : {}),
    buildSnapshot: () => ({
      config: sanitizeConfig(app.cfg),
      logs: sliceLogs(persistentLogPath),
    }),
  });
  app.configPath = configPath;
  app.saveConfig = () => saveConfig(app.cfg, configPath);

  // 统一的热重载入口：就地合并新配置（保持 cfg 引用不变，localAuth / DNS rebinding
  // 防护这些启动时捕获引用的组件才能读到新值），并刷新 HealthStore 的冷却参数。
  // 文件监视与 POST /api/reload 都走这里，行为一致。loadConfig 抛错时调用方处理。
  app.applyConfig = (fresh) => {
    const changed = mergeConfigInPlace(app.cfg, fresh);
    if (changed) {
      health.cooldownErrorMs = app.cfg.gateway.cooldown_error_ms;
      health.cooldownAuthMs = app.cfg.gateway.cooldown_auth_ms;
      health.providerAuthCooldownMs = Math.max(1000, Number(app.cfg.gateway.provider_auth_cooldown_ms) || 1800000);
      health.providerAuthMaxMs = Math.max(health.providerAuthCooldownMs,
        Number(app.cfg.gateway.provider_auth_max_ms) || 21600000);
      health.failureThreshold = Math.max(1, Math.floor(Number(app.cfg.gateway.failure_threshold) || 3));
      health.ewmaAlpha = Math.min(1, Math.max(0.01, Number(app.cfg.gateway.health_ewma_alpha) || 0.2));
      logs.configure({
        max: app.cfg.gateway.max_log_entries,
        filePath: app.cfg.gateway.persistent_logs === true ? persistentLogPath : null,
        maxFileBytes: app.cfg.gateway.max_log_file_bytes,
        retention: app.cfg.gateway.log_retention,
      });
      app.catalogScheduler?.updateConfig();
    }
    return changed;
  };

  // ---- providers.json 热重载 ----
  // 网关只在启动时读一次配置;运行中手改 providers.json 既不生效,还会在下次
  // 面板保存时被内存态静默覆盖。这里轮询 mtime(2s,跨平台比 fs.watch 稳),
  // 检测到外部修改就重新加载;内容与当前一致(面板刚写回的)则静默跳过;
  // 编辑到一半 JSON 不合法时保留当前配置,状态变化时提示一次。
  // StatWatcher unref:轮询不阻止进程退出(测试环境依赖这一点),网关运行时
  // 有监听 socket 撑着事件循环,轮询照常工作。
  let lastSeen = null;
  try { lastSeen = fs.statSync(configPath); } catch { /* 文件可能尚未创建 */ }
  let lastLoadFailed = false;
  fs.watchFile(configPath, { interval: 2000 }, () => {
    // 不能用 curr.exists 判断文件在不在:现代 Node 的 Stats 上没有这个字段
    if (!fs.existsSync(configPath)) { lastSeen = null; return; }
    let stat;
    try { stat = fs.statSync(configPath); } catch { return; }
    if (lastSeen && stat.mtimeMs === lastSeen.mtimeMs && stat.size === lastSeen.size) return;
    try {
      const fresh = loadConfig(configPath);
      lastSeen = { mtimeMs: stat.mtimeMs, size: stat.size };
      lastLoadFailed = false;
      if (!app.applyConfig(fresh)) return;
      app.logs.add({ type: 'config_reloaded', final_status: 200, message: 'providers.json 被外部修改，已热重载' });
      console.log('[config] providers.json changed on disk, reloaded');
    } catch (err) {
      if (lastLoadFailed) return; // 仍在编辑中,提示一次就够
      lastLoadFailed = true;
      const msg = `providers.json 修改后加载失败，保留当前配置: ${err.message}`;
      console.warn(`[config] ${msg}`);
      app.logs.add({ type: 'config_reload_failed', final_status: 500, message: msg });
    }
  }).unref?.();

  // ---- CSRF 收口 ----
  // 跨站页面能发出的最远攻击是表单 POST(urlencoded/text)——它带不了自定义头,
  // 也发不出 application/json。/api 的写操作(POST/PUT/PATCH)强制要求 JSON
  // content-type 或自定义头,表单式跨站请求就到不了任何修改端点。GET/HEAD/
  // OPTIONS 与 DELETE 不拦(浏览器表单发不出 DELETE,跨域 DELETE 又会被 CORS
  // 预检拦下),读操作本就没有破坏面。
  app.use('/api', (req, res, next) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('application/json') || req.headers['x-requested-with']) return next();
    return res.status(403).json({
      error: { type: 'csrf_rejected', message: '写操作必须携带 application/json content-type 或 X-Requested-With 头（跨站请求防护）' },
    });
  });

  app.use(express.json({ limit: '25mb' }));

  // DNS rebinding 防护:攻击页面把自有域名解析到 127.0.0.1 后,浏览器发来的
  // 请求 Host 是攻击者域名,同源策略拦不住这种请求。合法的本地访问只会用
  // localhost / IP 字面量做 Host。额外的合法域名走 gateway.allowed_hosts
  // 显式配置（点开头的域名后缀，如 ".example.com"），面板预览域名就是这种
  // 场景；不在清单里的带域名 Host 一律 403。IP 字面量放行是为了兼容把 host
  // 绑到 0.0.0.0 后用局域网 IP 访问的场景。
  function hostAllowed(hostHeader) {
    if (!hostHeader) return true; // HTTP/1.0 等极简客户端不带 Host
    const hostname = hostHeader.replace(/:\d+$/, '').replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    if (hostname === 'localhost' || hostname === cfg.gateway.host) return true;
    if (net.isIP(hostname) !== 0) return true;
    for (const entry of cfg.gateway.allowed_hosts || []) {
      const suffix = entry.trim().toLowerCase();
      if (hostname === suffix.slice(1) || hostname.endsWith(suffix)) return true;
    }
    return false;
  }
  app.use((req, res, next) => {
    if (!hostAllowed(req.headers.host)) {
      return res.status(403).json({
        error: { type: 'host_not_allowed', message: `Host "${req.headers.host}" 不是本地地址，已拒绝（DNS rebinding 防护）` },
      });
    }
    next();
  });

  // /api/ping 特意放在鉴权中间件之前：前端面板需要在还没填/填错本地 key 时
  // 也能判断"网关进程是否在线"，这条路由不暴露任何配置或凭据。
  // boot_id 供观测页检测网关重启(日志 seq 会归零重计),同样不暴露敏感信息。
  app.get('/api/ping', (req, res) => res.json({ ok: true, name: 'local-llm-gateway', boot_id: app.logs.bootId }));

  // /v1/* 是客户端真正调用的三种协议入口，需要本地鉴权
  app.use('/v1', localAuth(cfg), createV1Router(app));

  // /api/* 可读取/修改上游凭据，使用独立管理员 key。旧配置只有在回环地址
  // 监听时才临时回退到 local_api_key；LAN 监听必须显式配置 admin_api_key。
  app.use('/api', adminAuth(cfg), createAdminRouter(app));
  app.use('/api', adminAuth(cfg), createCatalogRouter(app));
  app.use('/api', adminAuth(cfg), createFingerprintRouter(app));
  app.use('/api', adminAuth(cfg), createAssistantRouter(app));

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
