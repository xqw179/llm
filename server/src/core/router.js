// 同模型多 provider 的选择：priority 升序，跳过禁用和冷却中的
export function pickCandidates(cfg, health, model, now = Date.now()) {
  const entries = (cfg.routes[model] || [])
    .filter((r) => r.enabled !== false)
    .map((r) => ({ route: r, provider: cfg.providers.find((p) => p.id === r.provider_id) }))
    .filter((x) => x.provider && x.provider.enabled);

  entries.sort((a, b) => {
    const pa = a.route.priority ?? 999;
    const pb = b.route.priority ?? 999;
    if (pa !== pb) return pa - pb;
    return a.provider.id.localeCompare(b.provider.id);
  });

  const available = entries.filter((x) =>
    health.isAvailable(x.provider.id, model, now)
  );

  // 全部冷却中时，退化为全量列表（宁可再试一次冷却中的，也强过直接失败）
  return (available.length > 0 ? available : entries).map((x) => x.provider);
}

// 按 provider 类型拼接上游请求 URL
export function upstreamRequestPath(provider) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  switch (provider.type) {
    case 'openai-chat':
      return base + (provider.paths?.chat || '/chat/completions');
    case 'openai-responses':
      return base + (provider.paths?.responses || '/responses');
    case 'anthropic-messages': {
      if (provider.paths?.messages) return base + provider.paths.messages;
      // Anthropic SDK 约定：向 host 追加 /v1/messages；若 base 已含 /v1 则只追加 /messages
      return base + (base.endsWith('/v1') ? '/messages' : '/v1/messages');
    }
    default:
      throw new Error(`未知 provider type: ${provider.type}`);
  }
}
