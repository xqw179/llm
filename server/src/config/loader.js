import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..', '..', '..');
export const CONFIG_DIR = path.join(ROOT, 'config');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'providers.json');
const EXAMPLE_PATH = path.join(CONFIG_DIR, 'providers.example.json');

const GATEWAY_DEFAULTS = {
  host: '127.0.0.1',
  port: 17888,
  local_api_key: '',
  request_timeout_ms: 120000,
  // body 读取阶段的空闲超时:相邻两块数据之间的最大间隔。callProvider 的总超时
  // 只保护到响应头到达,之后的 JSON 解析/SSE 读取全靠这个兜住"上游发一帧后装死"。
  body_idle_ms: 120000,
  cooldown_error_ms: 60000,
  cooldown_auth_ms: 300000,
  max_log_entries: 500,
};

export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

// 示例配置里的出厂默认 key:它本身是公开的(进了仓库和文档),继续用着等于
// 没有鉴权。启动警告与面板告警都以此为准——比"只警告空 key"严格一档,
// 因为空 key 至少还会被 index.js 的现有警告覆盖,默认值此前是无声放行的。
export const DEFAULT_LOCAL_API_KEY = 'llgw-local-key-please-change';

// configPath 可覆盖，默认才是真实的 config/providers.json。
// 测试/隔离场景必须显式传入一个临时路径，绝不能让测试触发对真实配置文件的写入
// —— 这里曾经因为 saveConfig 硬编码 CONFIG_PATH，导致一次测试运行直接覆盖了
// 用户手工配置的真实 providers.json（教训见 tests/gateway.test.js 的隔离方式）。
export function loadConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.copyFileSync(EXAMPLE_PATH, configPath);
    console.warn(`[config] ${configPath} not found, copied from providers.example.json. Please fill in real API keys via the admin panel or this file.`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const cfg = {
    gateway: { ...GATEWAY_DEFAULTS, ...(raw.gateway || {}) },
    providers: Array.isArray(raw.providers) ? raw.providers : [],
    routes: raw.routes && typeof raw.routes === 'object' ? raw.routes : {},
  };
  for (const p of cfg.providers) {
    if (!p.id) throw new Error('provider 缺少 id');
    if (!PROVIDER_TYPES.includes(p.type)) {
      throw new Error(`provider ${p.id} type 必须是 ${PROVIDER_TYPES.join(' / ')} 之一，当前: ${p.type}`);
    }
    p.enabled = p.enabled !== false;
    p.timeout_ms = p.timeout_ms || cfg.gateway.request_timeout_ms;
    p.headers = p.headers || {};
  }
  return cfg;
}

export function saveConfig(cfg, configPath = CONFIG_PATH) {
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, configPath);
}

// 把 fresh 的内容就地合并进 cfg，不替换 cfg 对象本身。
// 网关里有一批组件在启动时捕获了 cfg 引用（localAuth、DNS rebinding 防护、
// HealthStore 的冷却参数），热重载若用 `app.cfg = fresh` 整体替换引用，这些
// 组件会继续读旧配置——旧 local_api_key 永远有效、新 key 反而被拒。
// 返回 true 表示内容有变化；HealthStore 的冷却参数只有重启才能生效，变化时
// 由调用方提示（本函数不负责建日志）。
export function mergeConfigInPlace(cfg, fresh) {
  const comparable = (value) => ({
    ...value,
    gateway: { ...value.gateway, host: cfg.gateway.host, port: cfg.gateway.port },
  });
  const changed = JSON.stringify(comparable(cfg)) !== JSON.stringify(comparable(fresh));
  if (!changed) return false;

  // host/port 是启动时绑定的 socket 参数，运行中不能靠热重载迁移监听。
  // 保留旧值也让 stop/restart 始终能定位实际监听端口；改动会在下一次进程
  // 启动时由 loadConfig 读取生效。
  cfg.gateway = {
    ...cfg.gateway,
    ...fresh.gateway,
    host: cfg.gateway.host,
    port: cfg.gateway.port,
  };
  cfg.providers = fresh.providers;
  cfg.routes = fresh.routes;
  return true;
}

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '...' + key.slice(-4);
}
