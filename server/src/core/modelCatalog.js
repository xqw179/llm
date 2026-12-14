import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { ROOT } from '../config/loader.js';
import { fetchProviderModels } from '../upstreams/request.js';
import { EGRESS_PORT } from './python-egress.js';

// Catalog data is deliberately separate from providers.json.  It contains only
// safe inventory metadata: provider/model ids, status, time, and a fixed error
// category.  Never put a URL, response body, headers, or credentials here.
export const DEFAULT_CATALOG_PATH = path.join(ROOT, 'logs', 'model-catalog.json');
const MAX_ENTRIES = 10000;
const MAX_EVENTS = 10000;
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

function safeFixedError(value) {
  if (typeof value !== 'string') return 'unknown_error';
  const match = value.match(/^([A-Za-z0-9_]+)(?: \(HTTP (\d{3})\))?$/);
  if (!match || !SAFE_ERROR_KINDS.has(match[1])) return 'unknown_error';
  return match[2] ? `${match[1]} (HTTP ${match[2]})` : match[1];
}

function cleanModelIds(models) {
  return [...new Set((Array.isArray(models) ? models : [])
    .filter((m) => typeof m === 'string' && m.length > 0 && m.length <= 512))].sort();
}

const SAFE_SOURCES = new Set(['provider_models', 'manual', 'scheduled', 'unknown']);
const SAFE_EVENT_TYPES = new Set(['model_added', 'model_removed', 'scan_failed', 'scan_recovered']);

function safeSource(source) {
  if (typeof source !== 'string' || !source.trim()) return 'unknown';
  const value = source.trim().slice(0, 64);
  return SAFE_SOURCES.has(value) ? value : 'unknown';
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
  if (Object.hasOwn(entry, 'source')) result.source = safeSource(entry.source);
  if (entry.status === 'error') result.error = safeFixedError(entry.error);
  return result;
}

function safeEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (!SAFE_EVENT_TYPES.has(event.type)
      || typeof event.provider_id !== 'string'
      || !event.provider_id.length
      || typeof event.time !== 'string'
      || !Number.isFinite(Date.parse(event.time))) return null;
  const result = {
    type: event.type,
    provider_id: event.provider_id.slice(0, 128),
    time: event.time,
    source: safeSource(event.source),
  };
  if (typeof event.model_id === 'string' && event.model_id.length <= 512) {
    result.model_id = event.model_id;
  }
  if (typeof event.error === 'string') result.error = safeFixedError(event.error);
  return result;
}

function loadCatalogDocument(catalogPath) {
  try {
    const data = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    // v0 was a bare array and v1 was { version: 1, entries }. Both remain
    // readable so upgrading never discards an existing inventory.
    const entries = Array.isArray(data) ? data : data?.entries;
    if (!Array.isArray(entries)) return { entries: [], events: [], version: 0 };
    const events = Array.isArray(data) ? [] : data.events;
    return {
      entries: entries.map(safeEntry).filter(Boolean).slice(-MAX_ENTRIES),
      events: (Array.isArray(events) ? events : []).map(safeEvent).filter(Boolean).slice(-MAX_EVENTS),
      version: Number.isInteger(data?.version) ? data.version : 0,
    };
  } catch {
    return { entries: [], events: [], version: 0 };
  }
}

export function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  return loadCatalogDocument(catalogPath).entries;
}

export function saveCatalog(entries, catalogPath = DEFAULT_CATALOG_PATH, { events = [] } = {}) {
  const clean = entries.map(safeEntry).filter(Boolean).slice(-MAX_ENTRIES);
  const cleanEvents = events.map(safeEvent).filter(Boolean).slice(-MAX_EVENTS);
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  const tmp = `${catalogPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 2, entries: clean, events: cleanEvents }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, catalogPath);
}

export function createModelCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  const document = loadCatalogDocument(catalogPath);
  let entries = document.entries;
  let events = document.events;
  // Keep the last known successful inventory across a failed scan. This is
  // important for recovery: a transient outage must not report every model as
  // newly added when the provider comes back.
  const successfulModels = new Map();
  function latestProviderState(providerId) {
    const rows = entries.filter((entry) => entry.provider_id === providerId);
    if (!rows.length) return { models: new Set(), failed: false };
    const scannedAt = rows.reduce((latest, row) => (row.scanned_at > latest ? row.scanned_at : latest), '');
    const current = rows.filter((row) => row.scanned_at === scannedAt);
    return {
      models: new Set(current.filter((row) => row.status === 'available' && row.model_id).map((row) => row.model_id)),
      failed: current.some((row) => row.status === 'error'),
    };
  }
  for (const entry of entries) {
    if (entry.status !== 'available' || !entry.model_id) continue;
    if (!successfulModels.has(entry.provider_id)) successfulModels.set(entry.provider_id, new Set());
    successfulModels.get(entry.provider_id).add(entry.model_id);
  }
  for (const event of events) {
    if (!successfulModels.has(event.provider_id)) successfulModels.set(event.provider_id, new Set());
    const models = successfulModels.get(event.provider_id);
    if (event.type === 'model_added' && event.model_id) models.add(event.model_id);
    if (event.type === 'model_removed' && event.model_id) models.delete(event.model_id);
  }
  function appendEvent(event) {
    const clean = safeEvent(event);
    if (clean) events.push(clean);
  }
  return {
    path: catalogPath,
    entries: () => entries.slice(),
    events: () => events.slice(),
    replaceForProviders(results, { source = 'manual', scannedAt } = {}) {
      const safeResults = Array.isArray(results) ? results.filter((result) => result && typeof result.provider_id === 'string') : [];
      const ids = new Set(safeResults.map((r) => r.provider_id));
      const eventTime = typeof scannedAt === 'string' && Number.isFinite(Date.parse(scannedAt))
        ? scannedAt : new Date().toISOString();
      for (const result of safeResults) {
        const previous = latestProviderState(result.provider_id);
        const previousModels = successfulModels.get(result.provider_id) || previous.models;
        const nextModels = new Set(Array.isArray(result.models) ? cleanModelIds(result.models) : []);
        if (result.ok) {
          for (const model_id of nextModels) {
            if (!previousModels.has(model_id)) appendEvent({ type: 'model_added', provider_id: result.provider_id, model_id, time: eventTime, source });
          }
          for (const model_id of previousModels) {
            if (!nextModels.has(model_id)) appendEvent({ type: 'model_removed', provider_id: result.provider_id, model_id, time: eventTime, source });
          }
          if (previous.failed) appendEvent({ type: 'scan_recovered', provider_id: result.provider_id, time: eventTime, source });
          successfulModels.set(result.provider_id, nextModels);
        } else if (!previous.failed) {
          appendEvent({ type: 'scan_failed', provider_id: result.provider_id, time: eventTime, source, error: result.error });
        }
      }
      entries = entries.filter((e) => !ids.has(e.provider_id));
      for (const result of safeResults) {
        const resultEntries = Array.isArray(result.entries) ? result.entries : [];
        entries.push(...resultEntries.map((entry) => {
          const decorated = entry?.source || (source !== 'manual' && source !== 'unknown')
            ? { ...entry, source: entry?.source || source }
            : entry;
          const clean = safeEntry(decorated);
          // A scan result belongs to exactly one provider. Do this check
          // before mutating the in-memory catalog, not only at save time.
          return clean?.provider_id === result.provider_id ? clean : null;
        }).filter(Boolean));
      }
      entries = entries.slice(-MAX_ENTRIES);
      events = events.map(safeEvent).filter(Boolean).slice(-MAX_EVENTS);
      saveCatalog(entries, catalogPath, { events });
      return entries.slice();
    },
    replaceForScan(results, options) {
      return this.replaceForProviders(results, options);
    },
    // 删除 provider 时清掉它的扫描记录。不记 model_removed 事件：那是「上游
    // 下架了模型」的语义，用来解释「模型为什么消失」；用户主动删渠道是配置
    // 变更，混进去会让变化历史读起来像是上游在动。
    removeProvider(providerId) {
      if (typeof providerId !== 'string' || !providerId) return false;
      const before = entries.length;
      entries = entries.filter((e) => e.provider_id !== providerId);
      successfulModels.delete(providerId);
      if (entries.length === before) return false;
      saveCatalog(entries, catalogPath, { events });
      return true;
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
    return { provider_id: provider.id, ok: !!out?.ok, models, entries, error: out?.ok ? null : safeError(out), scanned_at: scannedAt, source: 'provider_models' };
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

// Python 出口状态：只要有一个启用的 provider 标了 egress="python" 就需要它。
// 这里只回答"端口通不通"；身份由网关启动流程用每进程 token 校验。
export async function sidecarStatus(providers) {
  const requiredIds = providers
    .filter((p) => p?.enabled !== false && p?.egress === 'python')
    .map((p) => p.id);
  if (requiredIds.length === 0) {
    return { required: false, status: 'not_required', reason: '没有启用的 provider 使用 Python 出口' };
  }
  // The egress sentinel is intentionally protected by a per-process token,
  // so the dashboard must not call it (that would either fail or require
  // exposing the token). A short TCP connect answers the useful UI question;
  // index.js remains the authority that verifies the listener's identity.
  const listening = await new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: EGRESS_PORT });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 800);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); resolve(false); });
  });
  const who = requiredIds.join(', ');
  if (listening) {
    return { required: true, status: 'online', providers: requiredIds, reason: `端口在线；sidecar 身份已由网关启动流程校验（使用方：${who}）` };
  }
  return { required: true, status: 'offline', providers: requiredIds, reason: `provider ${who} 需要 Python 出口，但 ${EGRESS_PORT} 当前不可用（身份由网关启动流程校验）` };
}
