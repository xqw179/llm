import { scanProviders } from './modelCatalog.js';

// The scheduler is intentionally independent of Express. The application can
// wire it to app.cfg and app.modelCatalog, and call updateConfig() from its
// existing providers.json hot-reload path.
const DEFAULT_INTERVAL_MINUTES = 360;
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 10080;

function readGatewayConfig(value) {
  if (!value || typeof value !== 'object') return {};
  return value.gateway && typeof value.gateway === 'object' ? value.gateway : value;
}

function normalizeConfig(value) {
  const gateway = readGatewayConfig(value);
  return {
    enabled: gateway.catalog_auto_scan_enabled === true,
    intervalMinutes: Number.isInteger(gateway.catalog_scan_interval_minutes)
      ? Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, gateway.catalog_scan_interval_minutes))
      : DEFAULT_INTERVAL_MINUTES,
  };
}

/**
 * Create a non-overlapping model catalog scanner.
 *
 * providers may be an array or a function returning the current provider list;
 * config may be a gateway/config object or a function returning one. The
 * latter forms make config hot reload possible without recreating the timer.
 */
export function createModelCatalogScheduler({
  catalog,
  providers = [],
  config = {},
  scanner = scanProviders,
  onScan,
  clock = Date,
  timerApi = globalThis,
} = {}) {
  if (!catalog || typeof catalog.replaceForProviders !== 'function') {
    throw new TypeError('catalog.replaceForProviders is required');
  }
  if (typeof scanner !== 'function') throw new TypeError('scanner must be a function');

  let configValue = typeof config === 'function' ? config : () => config;
  let providerValue = typeof providers === 'function' ? providers : () => providers;
  let normalized = normalizeConfig(configValue());
  let timer = null;
  let started = false;
  let runPromise = null;
  let lastStartedAt = null;
  let lastFinishedAt = null;
  let lastError = null;
  let lastResult = null;
  let runCount = 0;
  let skippedOverlapping = 0;
  let nextRunAt = null;

  const now = () => {
    const value = typeof clock.now === 'function' ? clock.now() : Date.now();
    return new Date(value);
  };

  function clearTimer() {
    if (timer != null) {
      timerApi.clearTimeout(timer);
      timer = null;
    }
    nextRunAt = null;
  }

  function schedule() {
    clearTimer();
    if (!started || !normalized.enabled) return;
    const delay = normalized.intervalMinutes * 60 * 1000;
    nextRunAt = new Date(now().getTime() + delay).toISOString();
    timer = timerApi.setTimeout(() => {
      timer = null;
      nextRunAt = null;
      void runNow({ automatic: true }).then(schedule, schedule);
    }, delay);
    timer?.unref?.();
  }

  async function executeRun({ automatic = false } = {}) {
    const startedAt = now();
    lastStartedAt = startedAt.toISOString();
    lastError = null;
    runCount += 1;
    try {
      const currentProviders = await providerValue();
      const results = await scanner(Array.isArray(currentProviders) ? currentProviders : []);
      const entries = catalog.replaceForProviders(results, {
        source: automatic ? 'scheduled' : 'manual',
        scannedAt: results?.find?.((result) => result?.scanned_at)?.scanned_at,
      });
      lastResult = { results, entries, automatic };
      if (typeof onScan === 'function') await onScan(lastResult);
      return lastResult;
    } catch (error) {
      // Scheduler status is exposed to the admin UI. Do not retain arbitrary
      // exception text because an upstream/client library may echo a URL or
      // credential in it.
      lastError = { type: 'catalog_scan_failed' };
      throw error;
    } finally {
      lastFinishedAt = now().toISOString();
    }
  }

  function runNow(options = {}) {
    if (runPromise) {
      skippedOverlapping += 1;
      return runPromise;
    }
    runPromise = executeRun(options).finally(() => {
      runPromise = null;
    });
    return runPromise;
  }

  const scheduler = {
    start() {
      if (started) return scheduler.status();
      started = true;
      normalized = normalizeConfig(configValue());
      schedule();
      return scheduler.status();
    },
    stop() {
      started = false;
      clearTimer();
      return scheduler.status();
    },
    updateConfig(nextConfig) {
      if (nextConfig !== undefined) configValue = typeof nextConfig === 'function' ? nextConfig : () => nextConfig;
      normalized = normalizeConfig(configValue());
      if (started) schedule();
      return scheduler.status();
    },
    // Alias used by callers that already call their configuration reload hook
    // "refresh". Both forms are deliberately synchronous.
    refresh(nextConfig) {
      return scheduler.updateConfig(nextConfig);
    },
    runNow,
    status() {
      return {
        enabled: normalized.enabled,
        running: !!runPromise,
        started,
        interval_minutes: normalized.intervalMinutes,
        last_started_at: lastStartedAt,
        last_finished_at: lastFinishedAt,
        next_run_at: nextRunAt,
        run_count: runCount,
        skipped_overlapping: skippedOverlapping,
        last_error: lastError,
        last_result: lastResult ? {
          automatic: lastResult.automatic,
          provider_count: Array.isArray(lastResult.results) ? lastResult.results.length : 0,
          entry_count: Array.isArray(lastResult.entries) ? lastResult.entries.length : 0,
        } : null,
      };
    },
  };

  return scheduler;
}

export { normalizeConfig as normalizeCatalogSchedulerConfig };
