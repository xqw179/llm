import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { ROOT } from '../config/loader.js';
import { fetchProviderModels } from '../upstreams/request.js';

// Catalog data is deliberately separate from providers.json.  It contains only
// safe inventory metadata: provider/model ids, status, time, and a fixed error
// category.  Never put a URL, response body, headers, or credentials here.
export const DEFAULT_CATALOG_PATH = path.join(ROOT, 'logs', 'model-catalog.json');
const MAX_ENTRIES = 10000;
const SAFE_ERROR_KINDS = new Set([
  'network', 'network_error', 'timeout', 'auth_failed', 'rate_limit', 'rate_limited',
  'upstream_5xx', 'upstream_error', 'cloudflare_block', 'not_found', 'bad_request',
  'probe_incompatible', 'bad_response', 'body_timeout', 'body_too_large',
  'body_read_error', 'SECRET_ENV_MISSING', 'unknown', 'unknown_error',
]);

function safeError(out) {
  const kind = SAFE_ERROR_KINDS.has(out?.errorInfo?.kind) ? out.errorInfo.kind : 'unknown_error';
  const status = Number.isInteger(out?.status) && out.status > 0 ? out.status : undefined;
  return status ? `${kind} (HTTP ${status})` : kind;
}

function cleanModelIds(models) {
  return [...new Set((Array.isArray(models) ? models : [])
    .filter((m) => typeof m === 'string' && m.length > 0 && m.length <= 512))].sort();
}

function safeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.provider_id !== 'string' || typeof entry.model_id !== 'string') return null;
  if (!['available', 'error'].includes(entry.status)) return null;
  if (typeof entry.scanned_at !== 'string' || !Number.isFinite(Date.parse(entry.scanned_at))) return null;
  const result = {
    provider_id: entry.provider_id.slice(0, 128),
    model_id: entry.model_id.slice(0, 512),
    status: entry.status,
    scanned_at: entry.scanned_at,
  };
  if (entry.status === 'error' && typeof entry.error === 'string') result.error = entry.error.slice(0, 80);
  return result;
}

export function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  try {
    const data = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const entries = Array.isArray(data) ? data : data?.entries;
    if (!Array.isArray(entries)) return [];
    return entries.map(safeEntry).filter(Boolean).slice(-MAX_ENTRIES);
  } catch {
    return [];
  }
}

export function saveCatalog(entries, catalogPath = DEFAULT_CATALOG_PATH) {
  const clean = entries.map(safeEntry).filter(Boolean).slice(-MAX_ENTRIES);
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  const tmp = `${catalogPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: clean }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, catalogPath);
}

export function createModelCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  let entries = loadCatalog(catalogPath);
  return {
    path: catalogPath,
    entries: () => entries.slice(),
    replaceForProviders(results) {
      const ids = new Set(results.map((r) => r.provider_id));
      entries = entries.filter((e) => !ids.has(e.provider_id));
      for (const result of results) entries.push(...result.entries);
      entries = entries.slice(-MAX_ENTRIES);
      saveCatalog(entries, catalogPath);
      return entries.slice();
    },
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

export async function scanProviders(providers, { fetcher = fetchProviderModels, concurrency = 4 } = {}) {
  const targets = providers.filter((p) => p?.enabled !== false);
  const scannedAt = new Date().toISOString();
  return mapWithConcurrency(targets, Math.max(1, Math.min(8, concurrency)), async (provider) => {
    let out;
    try { out = await fetcher(provider); } catch (error) {
      out = { ok: false, errorInfo: { kind: error?.code === 'ETIMEDOUT' ? 'timeout' : 'network_error' } };
    }
    const models = cleanModelIds(out?.models);
    // Keep an empty successful scan as one metadata row so the UI can tell
    // "scanned and empty" apart from "never scanned". Empty model_id is an
    // internal provider-level marker and is omitted from model aggregates.
    const entries = out?.ok
      ? (models.length ? models : ['']).map((model_id) => ({ provider_id: provider.id, model_id, status: 'available', scanned_at: scannedAt }))
      : [{ provider_id: provider.id, model_id: '', status: 'error', scanned_at: scannedAt, error: safeError(out) }];
    return { provider_id: provider.id, ok: !!out?.ok, models, entries, error: out?.ok ? null : safeError(out) };
  });
}

export function catalogView(entries) {
  const latestByProvider = new Map();
  for (const entry of entries) {
    if (!latestByProvider.has(entry.provider_id)) latestByProvider.set(entry.provider_id, []);
    latestByProvider.get(entry.provider_id).push(entry);
  }
  const byProvider = [...latestByProvider.entries()].map(([provider_id, rows]) => {
    const latest = rows.reduce((a, b) => (Date.parse(a.scanned_at) >= Date.parse(b.scanned_at) ? a : b));
    const scanned_at = latest.scanned_at;
    const models = rows.filter((e) => e.status === 'available' && e.scanned_at === scanned_at && e.model_id).map((e) => e.model_id).sort();
    const errorRow = rows.find((e) => e.status === 'error' && e.scanned_at === scanned_at);
    return { provider_id, scanned_at, status: errorRow ? 'error' : 'ok', models, error: errorRow?.error || null };
  }).sort((a, b) => a.provider_id.localeCompare(b.provider_id));
  const models = [...new Set(byProvider.flatMap((p) => p.models))].sort();
  return { entries: entries.slice(), by_provider: byProvider, models, last_scanned_at: entries.reduce((latest, e) => !latest || e.scanned_at > latest ? e.scanned_at : latest, null) };
}

export async function sidecarStatus(providers) {
  const required = providers.some((p) => {
    if (p?.enabled === false) return false;
    try { const u = new URL(p.base_url); return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.port === '8788'; } catch { return false; }
  });
  if (!required) return { required: false, status: 'not_required', reason: '没有启用的 provider 使用本地 Merge sidecar' };
  // The sidecar sentinel is intentionally protected by a per-process token,
  // so the dashboard must not call it (that would either fail or require
  // exposing the token). A short TCP connect answers the useful UI question;
  // index.js remains the authority that verifies the listener's identity.
  const listening = await new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 8788 });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 800);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); resolve(false); });
  });
  if (listening) return { required: true, status: 'online', reason: '端口在线；sidecar 身份已由网关启动流程校验' };
  return { required: true, status: 'offline', reason: '需要 Merge sidecar，但 8788 当前不可用（身份由网关启动流程校验）' };
}
