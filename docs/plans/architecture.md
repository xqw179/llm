# 架构说明

## 请求生命周期

```text
客户端请求（chat/responses/messages 三选一）
  │
  ▼
localAuth 中间件（校验 gateway.local_api_key）
  │
  ▼
对应入口路由（server/src/routes/v1.js）
  │  把入口协议的 body 转成 canonical 请求
  ▼
handleCanonicalRequest（server/src/core/handler.js）
  │  1. pickCandidates()：按模型查 routes，过滤 enabled，按 priority 排序，
  │     跳过冷却中的 (provider, model) 组合
  │  2. 依次尝试每个候选 provider：
  │     - canonical -> 该 provider 类型的上游请求体
  │     - callProvider()：真实发起 HTTP 请求，超时/网络错误/HTTP 错误分类
  │     - 成功：health.recordSuccess，上游响应 -> canonical -> 客户端协议，返回
  │     - 失败且可重试：health.recordFailure，记录 attempt，换下一个候选
  │     - 失败且不可重试，或已是最后一个候选：记录日志，把错误返回给客户端
  │  3. 流式响应：forwardStream() 逐个解析上游 SSE data 帧为 canonical delta，
  │     再编码成客户端协议对应的 SSE 帧，边解析边转发（不缓冲全部内容）
```

## 为什么用 canonical 中间格式而不是两两直接转换

三种协议两两互转共有 6 个方向；引入一个 canonical 格式后只需要 3 个"协议 ->
canonical"和 3 个"canonical -> 协议"，共 6 个函数，且新增第四种协议时只需
新增 2 个函数而不是再排列组合。canonical 格式定义在
`server/src/adapters/normalize.js` 顶部注释里。

## 错误分类与故障转移策略（`server/src/core/classify.js`）

| 上游返回 | 分类 kind | 是否允许换下一个 provider | 备注 |
|---|---|---|---|
| Cloudflare/WAF HTML 拦截页 | `cloudflare_block` | 是 | 通过 `content-type: text/html` + 关键字识别 |
| 429 | `rate_limit` | 是 | |
| 408 / 网络超时 | `timeout` | 是 | |
| 5xx | `upstream_5xx` | 是 | |
| 401 / 403（JSON） | `auth_failed` | 是，但冷却时间更长 | 避免反复用同一把失效的 key 高频重试 |
| 404 | `not_found` | 是 | |
| 400 且提示 max_tokens 过小 | `probe_incompatible` | 是 | 常见于连接测试用 `max_tokens:1` 探测推理模型 |
| 其他 400 | `bad_request` | 否 | 通常是请求本身有问题，换 provider 也不会成功 |
| 网络异常（DNS/连接失败等） | `network` | 是 | |

冷却时间用指数退避（`server/src/core/health.js`），基础值来自
`gateway.cooldown_error_ms` / `gateway.cooldown_auth_ms`，连续失败次数越多
退避越长，上限 10 分钟。

## 为什么本地网关鉴权和上游 401/403 要分开状态码语义

如果网关把"上游 401/403"也原样返回 401，客户端可能误以为是自己没有正确
提供本地网关的 key，从而去检查错误的凭证。当前策略：

- 本地网关自身鉴权失败 → 固定 401，消息里明确写"本地网关鉴权失败"。
- 上游返回鉴权类错误（`auth_failed`）且所有候选都失败 → 折算成 502，避免
  和本地 401 混淆。
- 其他上游错误（包括被 Cloudflare 拦截的 403）→ 保留原始状态码，因为这类
  错误对客户端有诊断价值（例如客户端可以据此判断"应该重试"还是"应该
  换个网络环境"）。

## 已知限制（详见 README「能力边界」一节）

tools/reasoning/多模态透传但不做协议级转换；`stop_reason` 近似映射；不做
Cloudflare 绕过；不支持 embeddings/images/audio/realtime。
