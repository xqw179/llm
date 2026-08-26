// 本地网关自身的鉴权：客户端（ZCode/Codex 等）连接这个网关时使用的 key，
// 与上游各 provider 的真实 api_key 是两套完全独立的凭证。
// gateway.local_api_key 留空 = 不做本地鉴权（仅建议在纯本机单用户场景下这样用）。
export function localAuth(cfg) {
  return (req, res, next) => {
    const required = cfg.gateway.local_api_key;
    if (!required) return next();

    const header = req.headers['authorization'] || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : null;
    const xApiKey = req.headers['x-api-key'];
    const provided = bearer || xApiKey;

    if (provided !== required) {
      return res.status(401).json({
        error: { type: 'local_auth_failed', message: '本地网关鉴权失败：请在 Authorization: Bearer 或 x-api-key 中提供 gateway.local_api_key' },
      });
    }
    next();
  };
}
