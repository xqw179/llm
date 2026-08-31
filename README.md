# Local LLM Gateway

本机统一 LLM 网关：把多个中转/官方 provider 集中管理在一个本地地址上，
客户端（ZCode、Codex、Claude Code、任意 OpenAI/Anthropic SDK）始终连同一个
`http://127.0.0.1:17888`，模型 ID 保持你原来写的样子，网关只负责在多个上游
之间按**优先级 + 健康状态**选路和故障转移，并在三种主流协议之间做转换：

- OpenAI Chat Completions：`POST /v1/chat/completions`
- OpenAI Responses：`POST /v1/responses`
- Anthropic Messages：`POST /v1/messages`

配套 React 前端面板管理 provider、模型路由、健康状态、请求日志，并提供
一个手动测试控制台。

与 `D:\workspace\mgw_proxy.py`（单一 Merge Gateway 反代）完全独立，互不影响。

## 核心设计

- **模型 ID 不重命名**：客户端发什么模型名，网关就用什么名字去匹配路由表；
  不做 `fast-chat -> gpt-5.6-luna` 这类别名映射。
- **同模型多 provider**：在 `config/providers.json` 的 `routes` 里，一个模型
  ID 可以对应多个 provider，按 `priority` 从小到大依次尝试。
- **健康状态 + 冷却**：某个 (provider, model) 组合连续失败会进入冷却期（指数
  退避，鉴权失败冷却更久），冷却期内该组合被跳过，但不会被永久禁用。
- **协议互转**：内部有一层 canonical 请求/响应格式，三种协议互相转换都经过
  它。这保证了"用 Anthropic Messages 协议调用一个只支持 OpenAI Chat 的
  provider"这种跨协议场景也能工作。
- **本地网关自身的鉴权**（`gateway.local_api_key`）与每个上游 provider 的
  `api_key` 是两套完全独立的凭证，不会混用。

## 快速开始

```powershell
Set-Location D:\workspace\local-llm-gateway
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1
```

首次运行会自动：装后端依赖 → 装前端依赖 → 构建前端 → 从
`config/providers.example.json` 生成 `config/providers.json`。

打开面板：<http://127.0.0.1:17888/>，先在左下角填入
`config/providers.json` 里的 `gateway.local_api_key`（建议改成你自己的随机
字符串），再去 Providers 页添加真实的 provider。

### 开机自启（无窗口）

```text
双击 scripts\start.vbs
```

或把 `start.vbs` 放进：

```text
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\
```

日志会写到 `logs/gateway.out.log`。停止：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop.ps1
```

## 配置格式（`config/providers.json`）

```jsonc
{
  "gateway": {
    "host": "127.0.0.1",
    "port": 17888,
    "local_api_key": "换成你自己的随机字符串",
    "request_timeout_ms": 120000,
    "body_idle_ms": 120000,       // body 读取阶段的空闲超时（相邻数据块最大间隔）
    "cooldown_error_ms": 60000,   // 一般错误的初始冷却时长
    "cooldown_auth_ms": 300000,   // 鉴权失败的初始冷却时长（更保守）
    "max_log_entries": 500
  },
  "providers": [
    {
      "id": "merge",                 // 全局唯一，用来在 routes 里引用
      "name": "Merge Gateway",
      "type": "openai-chat",         // openai-chat | openai-responses | anthropic-messages
      "base_url": "https://api-gateway.merge.dev/v1",
      "api_key": "mg_xxx",
      "enabled": true,
      "timeout_ms": 120000,
      "headers": {}                  // 额外/覆盖 header，例如自定义 User-Agent
    }
  ],
  "routes": {
    "glm-5.3": [
      { "provider_id": "merge", "priority": 1, "enabled": true },
      { "provider_id": "pie",   "priority": 2, "enabled": true }
    ]
  }
}
```

#### upstream_model：让不同 provider 用不同的上游模型名

路由的 key 是对客户端暴露的统一模型 ID。默认情况下发往任何 provider 的请求
都用这个 ID。当某家上游只认另一个名字时（例如中转站要求 `zai/glm-5.3-flash`），
给该条路由加可选的 `upstream_model`：

```json
"routes": {
  "glm-5.3-flash": [
    { "provider_id": "merge", "priority": 1, "enabled": true },
    { "provider_id": "zai", "priority": 2, "enabled": true,
      "upstream_model": "zai/glm-5.3-flash" }
  ]
}
```

- 缺省或留空 = 上游收到网关模型 ID，旧配置零迁移；
- 故障转移时每个 provider 各自拿到自己路由条目里的模型名；
- 健康度/冷却按统一模型 ID 共享统计；
- `/v1/models` 只列统一 ID，客户端感知不到上游真名；响应里的 `model`
  字段同样回显统一 ID。

也可以完全通过面板的 Providers / Routing 页面增删改，改动会立即写回这个
文件（`PUT/POST/DELETE` 后同步落盘）。运行中直接手工编辑这个文件同样生效：
网关每 2 秒检查一次文件改动并热重载（编辑到一半 JSON 不合法时保留当前
配置，恢复合法后自动重载，两次都会在日志里留下记录）。

## 接入 ZCode / Codex / Claude Code / OpenAI SDK

统一把对应工具的 base URL 指向本网关，API Key 填 `gateway.local_api_key`：

| 工具 | 配置项 | 值 |
|---|---|---|
| OpenAI SDK / 任意 openai-compatible 客户端 | `base_url` | `http://127.0.0.1:17888/v1` |
| Anthropic SDK / Claude Code | `ANTHROPIC_BASE_URL` | `http://127.0.0.1:17888` |
| Codex CLI（`wire_api = "responses"`） | `base_url` | `http://127.0.0.1:17888/v1` |
| ZCode 自定义 provider | `kind` | 按你原来的 provider 类型（openai-compatible 或 anthropic）不变，只改 baseURL |

模型名继续填你在 `routes` 里注册的原始模型 ID。

## 能力边界（重要，MVP 阶段的真实限制）

1. **只保证纯文本对话可靠**：三协议互转对 `messages/system/max_tokens/
   temperature/stream` 做了严谨适配，并有自动化测试覆盖（非流式 + 流式 +
   跨协议 + 故障转移 + 思考参数透传 + 多轮工具调用 + 客户端错误不影响
   健康度 + 上游装死超时 + 思考透传 + count_tokens，共 95 个用例，见
   `tests/gateway.test.js`；
   另有 3 个用例以官方 openai SDK 作为真实客户端做流式解析回归，见
   `tests/sdk-compat.test.js`）。`GET /v1/models` 同时兼容 OpenAI 与
   Anthropic 两种客户端形状；`POST /v1/messages/count_tokens` 优先转发
   anthropic-messages 上游精确计数，无可用上游时退回本地估算。
2. **tools / 思考(reasoning/thinking) / 多模态是"透传，不保证跨协议一致"**：
   - 思考控制参数（OpenAI 的 `reasoning` / `reasoning_effort`，Anthropic 的
     `thinking`）已加入透传白名单：客户端协议和上游 provider 类型**一致**
     时（例如都是 openai-chat，或都是 anthropic-messages），这些字段会原样
     转发到上游，已有自动化测试覆盖。但**跨协议路由时不转换字段名**——比如
     从 `/v1/messages` 发的 `thinking` 字段路由到一个 `openai-chat`
     provider，会被原样塞进 OpenAI 请求体，上游通常会直接忽略这个不认识的
     字段（不报错，但思考模式不会生效）。
   - 流式思考内容增量已支持**同协议透传**：chat 客户端收到 DeepSeek 风格的
     `reasoning_content`（任何上游来源都会折算成这个形状，纯展示用）；
     messages 客户端收到完整 thinking 块（含签名，仅 anthropic-messages
     上游——签名原样保留，客户端多轮回传时上游才能验签）；responses 客户端
     收到 reasoning item。**跨协议路由时思考内容整段丢弃**（其他来源的思考
     没有 Anthropic 签名，转发出去会在回传历史时被上游拒收），且不会像旧
     版本那样变成空 text 增量。非流式响应的思考块仍不转发。
   - **tools 已支持跨协议语义转换**：工具定义（Anthropic 的 `input_schema`
     ↔ OpenAI 的 `parameters`）、多轮工具历史（Anthropic 的 `tool_use` /
     `tool_result` 块 ↔ OpenAI 的 `tool_calls` / `role:"tool"` 消息）、
     Responses 协议的 `function_call` / `function_call_output` item、以及
     流式的增量参数拼接，请求与响应两个方向都做了完整转换并有测试覆盖。
     前提是模型本身支持 function calling。
3. **`stop_reason` 常见枚举已做协议间映射**：`stop`↔`end_turn`、
   `length`↔`max_tokens`、`tool_calls`↔`tool_use`、`refusal`↔`content_filter`
   在非流式与流式响应里都会转换成目标协议的原生取值；极少数罕见或供应商
   私有取值（如 Anthropic 的 `pause_turn`）仍会原样放行，若你的代码严格匹配
   `stop_reason` 枚举请自行核对。
4. **Cloudflare/WAF 拦截不会被自动绕过**：网关会把它识别为
   `cloudflare_block` 并计入健康失败、尝试同模型的下一个 provider，但不会
   伪造浏览器指纹去"闯关"。如果所有 provider 都被拦，会原样把最后一次的
   403 状态码和信息返回给客户端。
5. **未实现**：embeddings、images、audio、video、realtime、MCP/A2A、计费/
   用户系统、OAuth。这些不在当前 MVP 范围内。

## 目录结构

```text
server/src/
  config/    配置文件加载与保存
  core/      健康状态、错误分类、日志、SSE 解析、路由选择、核心 handler
  adapters/  三协议 canonical 互转 + 流式增量转换
  upstreams/ 实际发起上游 HTTP 请求
  routes/    /v1/* 客户端入口 + /api/* 管理接口
  middleware/ 本地鉴权
ui/          React + Vite 前端面板
tests/       Node 内置 test runner 用例 + 假上游（用于不依赖真实网络的回归测试）
scripts/     启动/停止/开机自启脚本
vendor/      mgw_proxy.py（网关内置本地代理，由 server 启动时拉起）
config/      providers.example.json（示例）+ providers.json（真实配置，已加入 .gitignore）
```

## 文档维护

项目有两份随代码演进的结构化文档，改动代码时需同步更新：

- `docs/项目索引.md` — 目录树、模块清单、符号清单、依赖关系、HTTP 路由索引
- `docs/接口规范.md` — HTTP/REST API 与模块/函数接口规范

约定：

1. 新增/删除文件、路由或导出符号时，同步更新上面两份文档（可让 AI 助手按 `api-spec-reviewer` 技能的 refresh 流程重跑扫描脚本）。
2. 未核实细节的条目保留 `<!-- TODO:深化 -->` 占位标记，不臆测填内容；核实后用整段真实内容替换标记。
3. 路径、签名、行号等扫描事实来自脚本扫描结果，以最近一次扫描为准，手改前先重扫。

## 开发

```powershell
npm install
npm --prefix ui install
npm test                 # 跑 tests/gateway.test.js，用假上游验证核心逻辑
npm run dev               # 后端热重载
npm --prefix ui run dev   # 前端开发模式（5173，自动代理到 17888）
```
