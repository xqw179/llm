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
  cooldown_error_ms: 60000,
  cooldown_auth_ms: 300000,
  max_log_entries: 500,
};

export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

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

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '...' + key.slice(-4);
}
