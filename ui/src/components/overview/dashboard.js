export function series(days, end, length) {
  const lookup = new Map(days.map(d => [d.date, d]));
  return Array.from({ length }, (_, i) => {
    const date = new Date(end - (length - 1 - i) * 86400000).toISOString().slice(0, 10);
    const day = lookup.get(date);
    return { date, calls: day?.calls ?? 0, tokens: (day?.input_tokens ?? 0) + (day?.output_tokens ?? 0), cost: day?.cost_usd ?? 0 };
  });
}

export function topModels(groups) {
  const totals = new Map();
  for (const { model, calls } of groups) totals.set(model, (totals.get(model) || 0) + calls);
  return [...totals].filter(([, n]) => n > 0).sort((a,b) => b[1] - a[1]).slice(0, 5);
}

export function distribution(data, health) {
  const verified = new Set((data.healthy_routes || []).flatMap(r => r.targets.map(t => t.provider_id)));
  const cooling = new Set(health.filter(h => h.available === false).map(h => h.provider_id));
  const counts = [0, 0, 0, 0];
  for (const p of data.provider_status) {
    const bucket = !p.enabled ? 3 : verified.has(p.id) ? 0 : cooling.has(p.id) ? 1 : 2;
    counts[bucket]++;
  }
  return counts;
}
