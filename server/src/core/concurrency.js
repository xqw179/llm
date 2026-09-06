// Non-blocking concurrency guards for providers and individual model routes.
// A request either gets a lease immediately or is skipped, allowing failover to
// another provider and preventing an overloaded upstream from queueing forever.
export class ConcurrencyLimiter {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.activeProviders = new Map();
    this.activeRoutes = new Map();
  }

  acquire({ providerId, routeKey, providerLimit, routeLimit }) {
    const pLimit = finiteLimit(providerLimit);
    const rLimit = finiteLimit(routeLimit);
    const pActive = this.activeProviders.get(providerId) || 0;
    const rActive = this.activeRoutes.get(routeKey) || 0;
    if ((pLimit && pActive >= pLimit) || (rLimit && rActive >= rLimit)) return null;
    this.activeProviders.set(providerId, pActive + 1);
    this.activeRoutes.set(routeKey, rActive + 1);
    let released = false;
    return {
      acquired_at: this.now(),
      release: () => {
        if (released) return;
        released = true;
        decrement(this.activeProviders, providerId);
        decrement(this.activeRoutes, routeKey);
      },
    };
  }

  snapshot() {
    return {
      providers: Object.fromEntries(this.activeProviders),
      routes: Object.fromEntries(this.activeRoutes),
    };
  }
}

function finiteLimit(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function decrement(map, key) {
  const next = (map.get(key) || 1) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

export function concurrencyLimits(provider, route) {
  return {
    providerLimit: provider?.max_concurrency ?? provider?.concurrency_limit,
    routeLimit: route?.max_concurrency ?? route?.concurrency_limit,
  };
}
