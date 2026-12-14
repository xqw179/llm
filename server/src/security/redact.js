// 出站秘钥脱敏：请求发往上游之前，把**看起来像凭据的字符串**就地替换成
// `[REDACTED:类型]`，替换发生在上游请求体编码之后、fetch 之前。
//
// 为什么放在网关出站口而不是客户端：
//   这个网关是本机所有 LLM 客户端（DSH / Cursor / Claude Code / 脚本）的统一
//   出口，客户端侧漏拦一次就等于把明文 key 发给了中转站。只有出站这一跳是
//   所有调用方的共同路径。
//
// 为什么是"替换"而不是"拦截"：
//   拦截会让整轮对话失败，而会话里出现 key 的场合大多是"帮我看看这段配置为
//   什么 401"。替换成 `[REDACTED:openai_key]` 后模型仍能理解上下文结构，同时
//   明文永远不出本机。代价必须说清楚：上游看到的是占位符，模型无法据此复现
//   原值，也不会知道原来的长度。
//
// 默认关闭。provider 级 `redact_secrets: true` 或网关级
// `gateway.redact_secrets: true` 才启用，避免改变既有行为。
//
// 熵判据与部分形态参考了 gitleaks（MIT License, Copyright (c) 2019 Zachary
// Rice, https://github.com/gitleaks/gitleaks）的 config/gitleaks.toml。那边有
// 222 条规则、按厂商逐条维护；这里没有全盘照搬，理由见下方"为什么不用纯正则"
// 的说明——它跑在 git 历史里，误报只是多一条告警；我们跑在对话热路径上，
// 误报会直接改写模型看到的上下文。

// 香农熵：衡量一个字符串的"随机程度"。截获自 gitleaks 的核心思路——
// 人类起的名字（example / changeme / password / account）熵低，真实密钥
// （base62 随机串）熵高，这一条判据顶得上一长串特例名单。
// 实测：example=2.52 changeme=2.75 password=2.75 | 真实 key ≥ 3.3
export function shannonEntropy(value) {
  if (typeof value !== 'string' || value === '') return 0;
  const freq = new Map();
  for (const ch of value) freq.set(ch, (freq.get(ch) || 0) + 1);
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}


// 检测面刻意只覆盖"秘钥类"：不碰身份证 / 手机号 / 银行卡。这类模式的误报
// （订单号、trace id、时间戳）代价是上下文被静默改写，而收益只是本机早已
// 知道的噪声。
//
// 顺序有意义：长块先于其内部片段（私钥块必须先整块吃掉，否则块体内的
// base64 会被后面的规则切碎成多个残块）。
const RULES = [
  {
    name: 'private_key',
    // 只匹配块头块尾，中间任意内容；[A-Z ]* 覆盖 RSA / EC / OPENSSH / DSA。
    re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g,
  },
  {
    // 连接串里的 userinfo 密码：scheme://user:password@host → scheme://user:[REDACTED:…]@host
    // 保留用户名（常是库名/租户名，删掉上下文就读不懂了），只吃密码段。
    name: 'connection_password',
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{4,})(@)/gi,
    // eslint-disable-next-line no-unused-vars
    mask: (match, head, _secret, tail) => `${head}[REDACTED:connection_password]${tail}`,
  },
  // Anthropic 的 sk-ant- 必须先于通用 sk- 规则，否则会被归成 openai_key。
  { name: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { name: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/g },
  // Stripe 的 sk_live_/rk_test_ 也是 sk- 家族，但用下划线；不单列会被
  // openai_key 的上划线形态误分类（两者都是占位符，只是类型标签不同）。
  { name: 'stripe_key', re: /\b[sr]k_(?:test|live|prod)_[A-Za-z0-9]{10,}/g },
  { name: 'cloud_access_key', re: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z])[0-9A-Z]{16}\b/g },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  // GitLab 家族前缀很多（glpat-/glrt-/gldt-/glcbt-…），统一按 `gl` + 2~6 个
  // 字母 + 分隔符 + 长串来匹配，比逐条枚举更耐新增类型（借自 gitleaks 的
  // 多规则并集思路，这里做了一次收敛）。
  { name: 'gitlab_token', re: /\bgl[a-z]{1,5}-[A-Za-z0-9_-]{20,}/g },
  { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: 'pypi_token', re: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  // Slack webhook 的完整路径就是凭据：services/{team}/{channel}/{secret}。
  // 整条 URL 换掉，而不是只吃最后一段——三段拼起来才有意义，留半截既没用也
  // 不好看（实测过按 43~56 字符匹最后一段会漏尾巴）。
  { name: 'slack_webhook', re: /https?:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{20,}(?![A-Za-z0-9+/])/g },
  // JWT：三段 base64url。宽松到只要求每段 ≥8 字符，因为 header/payload 短的
  // 情况真实存在；点分三段在普通文本里很少见，误报可接受。
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Authorization 头原文：只留 scheme，值整段换掉。
  {
    name: 'bearer_token',
    re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g,
    mask: (match, scheme) => `${scheme} [REDACTED:bearer_token]`,
  },
  // 键值对形式的凭据：api_key=...、"password": "..."、token: xxxx。
  // 无引号值要求 ≥8 字符、带引号值要求 ≥4 字符，避免把 `token: null` /
  // `password: 1` 这类正常字段误伤。
  //
  // 关键的排除项（都是实测踩出来的，不是想出来的）：值如果是一个**表达式**
  // 而不是字面量，说明这是代码里的变量引用，替换掉会把代码改成语法错误，
  // 模型随后会对着坏代码给错误建议：
  //   `const token = getAuthToken()` → `const token = [REDACTED:token]()`
  //   `api_key = os.environ["KEY"]`  → `api_key = [REDACTED:api_key]["KEY"]`
  // 所以凡是带调用括号、下标、成员访问、模板/环境变量引用的，一律放过——
  // 那些位置的秘密本来也不是硬编码的明文。
  {
    name: 'credential_pair',
    // 无引号值的字符集必须包含常见的密码符号（@ ! # $ % ^ & * + 等）：
    // 早先只收 [A-Za-z0-9._~+/=-]，导致 `password=p@ssw0rd!` 这种真实弱密码
    // 整条匹配不上——@ 把它截断了。这里放宽到"非空白、非引号、非括号逗号"：
    // 括号必须排除，否则 `getAuthToken()` 会被吃掉 `()`，"匹配后是调用"的
    // 判断就再也看不到它，结果是把函数调用当成秘密替换掉（实测踩到）。
    re: /\b(api[_-]?key|apikey|secret[_-]?key|access[_-]?key|client[_-]?secret|password|passwd|access[_-]?token|refresh[_-]?token|session[_-]?id|token)(["']?\s*[:=]\s*)(?:"([^"\n]{4,})"|'([^'\n]{4,})'|([^\s"',;`()\[\]]{8,}))/gi,
    mask: (match, key, sep, dq, sq, bare, ctx) => {
      const value = dq ?? sq ?? bare;
      // 已经是占位符、或者是 null/true/undefined 这类字面量，就不再套一层：
      // 同一段文本被重复脱敏时不该越滚越长。
      if (/^\[REDACTED:/.test(value)) return match;
      if (/^(?:null|true|false|undefined|none|<[^>]*>|\*+)$/i.test(value)) return match;
      // 代码里的变量引用 / 环境变量 / 函数调用 / 成员访问：不是明文秘密，别动。
      // （带引号的值已经由 dq/sq 分支固定成字面量，不受这条影响。）
      if (dq == null && sq == null) {
        // 看匹配位置**之后**的字符：值虽然只匹配到标识符，真正的语义在
        // 紧跟的 `(` / `[` / `.` 上——`getAuthToken()` 是调用，不是字面量。
        const after = ctx ? ctx.whole.slice(ctx.offset + match.length) : '';
        const isVariableRef = /^\s*[([.]/.test(after)          // getToken() / env["K"] / obj.prop
          || isMemberAccessPath(value)
          || /\$\{|\$\(|\bprocess\.env\b|\bos\.environ\b/i.test(value);
        if (isVariableRef) return match;
      }
      // 熵门槛（借自 gitleaks 的 generic-api-key 判据）：低熵的"值"多半是
      // 占位符或占位词——CHANGEME / your_token_here / example / xxxxxxxx ——
      // 把它们也替换掉只会让模型看不懂配置意图，却不减少任何泄露风险。
      // 阈值取 2.8：实测 example=2.52、changeme=2.75、password=2.75 被挡下，
      // 而 admin.root.pass=3.37、真实随机串 ≥4.0 全部保留。
      //
      // 注意这条**替代**了原先"特例名单"的做法（名单永远漏），但仍保留
      // 上面的变量引用判断——那是语法层面的，熵判据覆盖不到。
      if (MIN_SECRET_ENTROPY > 0 && shannonEntropy(value) < MIN_SECRET_ENTROPY) return match;
      // 熵不低但一看就是占位词的（placeholder=3.10 / insertyourkey=3.24），
      // 再加一层词表判断。两层缺一不可：单靠熵会放过 placeholder，单靠词表
      // 会放过 y0ur_r4nd0m_p4ss。
      if (isPlaceholderWord(value)) return match;
      // 保留原有的引号：JSON/YAML 片段被脱敏后仍然语法完好，模型和本地脚本
      // 都能继续解析这段配置。
      const placeholder = `[REDACTED:${keyToKind(key)}]`;
      const rendered = dq != null ? `"${placeholder}"` : sq != null ? `'${placeholder}'` : placeholder;
      return `${key}${sep}${rendered}`;
    },
  },
];

// 键值对类规则的熵门槛。设为 0 可关闭该判据（回到纯正则行为）。
const MIN_SECRET_ENTROPY = 2.8;

// 熵管不住的那一类：由不同字母组成、因此熵不低的占位词。
// `placeholder` 熵有 3.10、`insertyourkey` 3.24，都很"随机"，但显然不是秘密。
// 这一层借自 gitleaks 的 stopwords 机制（那边有一份几百词的清单，这里只保留
// 与本网关场景相关的常见写法，避免误伤真正的密码）。
const PLACEHOLDER_WORDS = new Set([
  'placeholder', 'changeme', 'change_me', 'change-me', 'example', 'sample',
  'yourtoken', 'your_token', 'your_token_here', 'yourkey', 'your_key',
  'yourapikey', 'your_api_key', 'insertyourkey', 'insert_key', 'replaceme',
  'replace_me', 'todo', 'fixme', 'dummy', 'fake', 'test', 'testing', 'secret',
  'password', 'passwd', 'token', 'apikey', 'api_key', 'none', 'empty',
  'undefined', 'null', 'redacted', 'xxx', 'yourpassword', 'your_password',
  // 刻意不收 p@ssw0rd / admin123 这类：它们是真人实际会用的弱密码，
  // 属于**必须脱敏**的对象，不是占位符。把它们放进名单等于放行明文。
]);

function isPlaceholderWord(value) {
  const lower = String(value).toLowerCase().replace(/[^a-z0-9@]/g, '');
  if (!lower) return true;
  if (PLACEHOLDER_WORDS.has(lower)) return true;
  // `your…` / `insert…` / `replace…` 开头且不长的，基本是模板占位
  // （your_token_here / insertyourkey）。刻意不含 `my…`：`My.Pass.Word123`
  // 这类大小写混合的值更像真人起的密码，实测被误伤过。
  if (/^(your|insert|replace|enter|put)/.test(lower) && lower.length < 24) return true;
  return false;
}

// 代码里的属性名。一个点分串（a.b.c）如果**最后一段**是这些词之一，几乎必然
// 是在读某个配置对象的字段（req.headers.token / config.db.password），而不是
// 硬编码的密码。这条比"熵"靠谱：实测 config.db.password=3.73 与
// admin.root.pass=3.37 的熵几乎不可区分，但最后一段是不是属性名一目了然。
const CODE_PROPERTY_NAMES = new Set([
  'password', 'passwd', 'pwd', 'token', 'secret', 'key', 'apikey', 'credential',
  'credentials', 'value', 'val', 'env', 'config', 'settings', 'options', 'headers',
  'id', 'name', 'url', 'host', 'port', 'user', 'username', 'auth', 'session', 'hash',
]);

// 判断一个无引号的值是不是代码里的成员访问路径。
// 规则：必须是 2 段以上、全小写标识符用点连接，且最后一段在属性名词表里。
// 这样 `admin.root.pass`（pass 不在表里）仍然会被脱敏，而
// `config.db.password` 放过——不追求 100% 精确，只求把最常见的一类误伤挡掉。
function isMemberAccessPath(value) {
  if (typeof value !== 'string' || !value.includes('.')) return false;
  const segments = value.split('.');
  if (segments.length < 2) return false;
  if (!segments.every((seg) => /^[a-z_$][a-z0-9_$]*$/.test(seg))) return false;
  return CODE_PROPERTY_NAMES.has(segments[segments.length - 1]);
}

// 键值对规则里的占位符类型按键名生成（password → [REDACTED:password]），
// 比统一的 credential_pair 更能让模型判断"丢的是什么"。
function keyToKind(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// 替换一段文本里的凭据。没有任何命中时返回原字符串本身（引用相等），调用方
// 可以据此跳过整棵树的复制。
export function redactText(text, stats = null) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, (match, ...rest) => {
      // rest 末尾是 offset 与整串；mask 需要 offset 才能看到「匹配之后的字符」
      // （正则里向后看是变长 lookbehind，Node 的 JS 引擎不支持）。
      const offset = rest[rest.length - 2];
      const whole = rest[rest.length - 1];
      const groups = rest.slice(0, -2);
      const mask = rule.mask;
      const replacement = mask ? mask(match, ...groups, { offset, whole }) : `[REDACTED:${rule.name}]`;
      if (replacement === match) return match;
      if (stats) {
        stats.hits += 1;
        stats.kinds[rule.name] = (stats.kinds[rule.name] || 0) + 1;
      }
      return replacement;
    });
  }
  return out;
}

// 递归遍历请求体，只改字符串叶子。返回新对象，绝不就地改写传入的 canonical：
// 同一份 canonical 会被多个候选 provider 复用，就地改写会让"没开脱敏的
// provider"也拿到占位符。
export function redactDeep(value, stats = null, seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value, stats);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, stats, seen));
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return value; // 防御循环引用（工具 schema 里出现过自引用）
  seen.add(value);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    // 键名本身也可能是凭据（把 key 当键的配置），但改键名会破坏结构语义，
    // 这里只脱值。
    out[k] = redactDeep(v, stats, seen);
  }
  return out;
}

// provider 级显式开关优先，否则继承网关级默认。undefined 表示"没表态"，
// 不能当成 false —— 那样网关级开关就永远失效了。
export function redactEnabled(provider, gateway = {}) {
  if (typeof provider?.redact_secrets === 'boolean') return provider.redact_secrets;
  return gateway?.redact_secrets === true;
}

// 一次出站请求的脱敏结果。
//   enabled=false → 该 provider 没开启，body 原样返回
//   hits=0        → 开了但这段请求里没有凭据，body 原样返回（不做无谓复制）
export function redactOutbound(body, { provider, gateway } = {}) {
  if (!redactEnabled(provider, gateway)) return { body, stats: null, enabled: false };
  const stats = { hits: 0, kinds: {} };
  const redacted = redactDeep(body, stats);
  return { body: stats.hits > 0 ? redacted : body, stats, enabled: true };
}

export const REDACT_RULE_NAMES = RULES.map((r) => r.name);
