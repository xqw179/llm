// Secret configuration helpers.
//
// A value may be kept out of providers.json by using an exact environment
// reference such as ${OPENAI_API_KEY}. References are deliberately strict:
// embedded/interpolated values are treated as ordinary plaintext for backwards
// compatibility, while only the complete ${ENV_VAR} form is resolved.

const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export class SecretResolutionError extends Error {
  constructor(variable, field) {
    super(`缺少环境变量 ${variable}（用于 ${field}）`);
    this.name = 'SecretResolutionError';
    this.code = 'SECRET_ENV_MISSING';
    this.variable = variable;
    this.field = field;
  }
}

export function envReferenceName(value) {
  if (typeof value !== 'string') return null;
  return ENV_REFERENCE.exec(value)?.[1] || null;
}

export function isEnvReference(value) {
  return envReferenceName(value) !== null;
}

// Resolve one secret without mutating the source object. Empty environment
// values are considered missing: silently sending an empty credential makes a
// configuration typo difficult to diagnose and can accidentally select an
// anonymous upstream.
export function resolveSecret(value, { field = 'secret', env = process.env } = {}) {
  const variable = envReferenceName(value);
  if (!variable) return value;
  const resolved = env?.[variable];
  if (typeof resolved !== 'string' || resolved.length === 0) {
    throw new SecretResolutionError(variable, field);
  }
  return resolved;
}

// Export-safe metadata. Never include the resolved value in this result.
export function describeSecret(value) {
  const variable = envReferenceName(value);
  if (variable) return { source: 'environment', variable, configured: typeof process.env[variable] === 'string' && process.env[variable].length > 0 };
  return { source: 'inline', configured: typeof value === 'string' && value.length > 0 };
}

export function redactSecretValue(value) {
  if (isEnvReference(value)) return `[environment: ${envReferenceName(value)}]`;
  return value ? '[REDACTED]' : '';
}

export function resolveProviderSecrets(provider) {
  const headers = {};
  for (const [name, value] of Object.entries(provider?.headers || {})) {
    headers[name] = typeof value === 'string'
      ? resolveSecret(value, { field: `provider ${provider.id} header ${name}` })
      : value;
  }
  return {
    ...provider,
    api_key: resolveSecret(provider?.api_key || '', { field: `provider ${provider.id} api_key` }),
    headers,
  };
}

