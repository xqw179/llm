// 网关使用两套权限：
// - gateway.local_api_key：仅用于 /v1 推理接口；
// - gateway.admin_api_key：用于 /api 管理接口，可读取/修改 provider 凭据。
//
// 为兼容升级前的纯本机配置，回环地址且未配置 admin_api_key 时，管理接口
// 暂时回退到 local_api_key。非回环监听不允许这个回退，避免把普通客户端 key
// 等价成远程管理凭据。
import crypto from 'node:crypto';
import { DEFAULT_ADMIN_API_KEY, DEFAULT_LOCAL_API_KEY } from '../config/loader.js';
import { resolveSecret } from '../security/secrets.js';

// 常量时间比较：长度不一致时也执行一次 timingSafeEqual，尽量抹平明显的
// 长度分支耗时差。HTTP 凭据始终先规范化为单个字符串。
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1'
    || /^127(?:\.\d{1,3}){3}$/.test(value);
}

export function gatewayExposureError(gateway) {
  if (isLoopbackHost(gateway.host)) return null;
  if (!gateway.local_api_key || gateway.local_api_key === DEFAULT_LOCAL_API_KEY) {
    return '非回环监听必须配置非空且非默认的 gateway.local_api_key';
  }
  if (!gateway.admin_api_key) {
    // 管理中间件会失败关闭；推理接口仍可安全提供服务。
    return null;
  }
  if (gateway.admin_api_key === DEFAULT_ADMIN_API_KEY || gateway.admin_api_key === gateway.local_api_key) {
    return '非回环监听的 gateway.admin_api_key 必须是独立的非默认凭据';
  }
  return null;
}

function providedCredential(req) {
  const header = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const xApiKey = Array.isArray(req.headers['x-api-key'])
    ? req.headers['x-api-key'][0]
    : req.headers['x-api-key'];
  return match?.[1] || xApiKey;
}

function authMiddleware(cfg, resolvePolicy) {
  return (req, res, next) => {
    const policy = resolvePolicy(cfg);
    if (policy.configurationError) {
      return res.status(503).json({
        error: { type: policy.errorType, message: policy.configurationError },
      });
    }
    if (!policy.required) return next();

    if (!timingSafeEqualStr(providedCredential(req), policy.required)) {
      return res.status(401).json({
        error: { type: policy.errorType, message: policy.failureMessage },
      });
    }
    next();
  };
}

export function localAuth(cfg) {
  return authMiddleware(cfg, (current) => {
    let localKey;
    try {
      localKey = resolveSecret(current.gateway.local_api_key, { field: 'gateway.local_api_key' });
    } catch (err) {
      return {
        required: null,
        errorType: err.code || 'secret_resolution_failed',
        configurationError: err.message,
      };
    }
    let adminKey = current.gateway.admin_api_key;
    if (adminKey) {
      try {
        adminKey = resolveSecret(adminKey, { field: 'gateway.admin_api_key' });
      } catch (err) {
        // A missing admin variable must close the management plane, but it
        // should not take down an otherwise valid inference key. Keep the
        // unresolved reference for the exposure comparison; adminAuth will
        // report the precise missing-variable error on /api requests.
        adminKey = current.gateway.admin_api_key;
      }
    }
    const exposureError = gatewayExposureError({ ...current.gateway, local_api_key: localKey, admin_api_key: adminKey });
    if (exposureError && !isLoopbackHost(current.gateway.host)) {
      return {
        required: null,
        errorType: 'unsafe_gateway_configuration',
        configurationError: exposureError,
      };
    }
    return {
      required: localKey,
      errorType: 'local_auth_failed',
      failureMessage: '推理接口鉴权失败：请在 Authorization: Bearer 或 x-api-key 中提供 gateway.local_api_key',
    };
  });
}

export function adminAuth(cfg) {
  return authMiddleware(cfg, (current) => {
    let adminKey = current.gateway.admin_api_key;
    if (adminKey) {
      try {
        adminKey = resolveSecret(adminKey, { field: 'gateway.admin_api_key' });
      } catch (err) {
        return {
          required: null,
          errorType: err.code || 'secret_resolution_failed',
          configurationError: err.message,
        };
      }
    }
    let localKey = current.gateway.local_api_key;
    if (localKey) {
      try {
        localKey = resolveSecret(localKey, { field: 'gateway.local_api_key' });
      } catch (err) {
        // A configured admin key can still protect the management plane while
        // the inference plane reports this missing variable independently.
        localKey = null;
      }
    }
    if (!isLoopbackHost(current.gateway.host)
      && (adminKey === DEFAULT_ADMIN_API_KEY || (adminKey && localKey && adminKey === localKey))) {
      return {
        required: null,
        errorType: 'unsafe_gateway_configuration',
        configurationError: '非回环监听的 gateway.admin_api_key 必须是独立的非默认凭据',
      };
    }
    if (adminKey) {
      return {
        required: adminKey,
        errorType: 'admin_auth_failed',
        failureMessage: '管理接口鉴权失败：请提供 gateway.admin_api_key',
      };
    }

    if (!isLoopbackHost(current.gateway.host)) {
      return {
        required: null,
        errorType: 'admin_auth_not_configured',
        configurationError: '网关监听非回环地址时必须配置独立的 gateway.admin_api_key',
      };
    }

    try {
      return {
        required: resolveSecret(current.gateway.local_api_key, { field: 'gateway.local_api_key' }),
        errorType: 'admin_auth_failed',
        failureMessage: '管理接口鉴权失败：尚未配置 admin_api_key，当前仅兼容 gateway.local_api_key',
      };
    } catch (err) {
      return {
        required: null,
        errorType: err.code || 'secret_resolution_failed',
        configurationError: err.message,
      };
    }
  });
}
