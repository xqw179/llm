// 本地网关自身的鉴权：客户端（ZCode/Codex 等）连接这个网关时使用的 key，
// 与上游各 provider 的真实 api_key 是两套完全独立的凭证。
// gateway.local_api_key 留空 = 不做本地鉴权（仅建议在纯本机单用户场景下这样用）。
import crypto from 'node:crypto';

// 常量时间比较:普通 === 在长度/前缀不同时耗时不同,理论上可被同机进程用
// 计时侧信道逐字节猜 key。长度不一致时也做一次比较,抹平耗时差。
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function localAuth(cfg) {
  return (req, res, next) => {
    const required = cfg.gateway.local_api_key;
    if (!required) return next();

    const header = req.headers['authorization'] || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : null;
    const xApiKey = req.headers['x-api-key'];
    const provided = bearer || xApiKey;

    if (!timingSafeEqualStr(provided, required)) {
      return res.status(401).json({
        error: { type: 'local_auth_failed', message: '本地网关鉴权失败：请在 Authorization: Bearer 或 x-api-key 中提供 gateway.local_api_key' },
      });
    }
    next();
  };
}
