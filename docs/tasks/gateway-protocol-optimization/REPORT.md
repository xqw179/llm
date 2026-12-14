# 网关协议边界优化 — 实现与验收

- 分支：`feat/gateway-observability-clean`
- 范围：`server/src/adapters/stream.js`、`server/src/adapters/normalize.js`、`tests/stream-tool-name.test.js`、`tests/role-normalize.test.js`
- 未触碰：`server/src/core/agent2api.js`、`server/src/core/handler.js`（保持接手前的既有 dirty 状态，未 reset/stash/覆盖）；未重启服务、未改配置、未提交、未推送。

## 1. 沿用与新增

接手的既有工作树改动（`ensureToolNameDelta` 把空串/非字符串降级为缺失、`resolveStreamToolName` 出口裁决、`normalizeRole`、system 合并、Anthropic system 提升、缓存断点保留）全部沿用，未回退。

本次新增的唯一实现改动在 Anthropic 流式编码的"名字迟到"分支：

- 改前（问题）：首帧无名但带 id/参数时，`stream.js` 会立刻以 `unknown_tool` 占位开 `content_block_start`，真名后到时 `tool_use.name` 已不可修正 —— 该上游被永久锁定在占位名。
- 改后：首帧无名只把 `{id, name, arguments}` 放进 `_anthropicPendingTools` 缓冲参数，不发任何块事件；真名到达时才开块；若文本/思考/收尾先推进，则在推进前统一占位开块并补稳定 id（`toolu_<streamId>_<index>`），保证 `message_start → content_block_start → input_json_delta → content_block_stop → message_delta → message_stop` 顺序与参数完整。

## 2. 验收命令与结果

```
$ node --test tests/stream-tool-name.test.js tests/role-normalize.test.js tests/gateway.test.js
tests 130 / pass 130 / fail 0 / duration_ms 7157
EXIT: 0
```

全量回归（额外确认未破坏其它协议路径）：

```
$ node --test tests/*.test.js
tests 589 / suites 1 / pass 589 / fail 0
EXIT: 0
```

## 3. 测试覆盖清单

`tests/stream-tool-name.test.js`（11 条，新增 1 条）：

| 用例 | 覆盖点 |
| --- | --- |
| chat 出口：首帧真名不被后续空 name 覆盖 | 空串降级为缺失，name 只下发一次 |
| responses 出口：added/done/completed 均为真名 | 客户端最终取用值 |
| messages 出口：start 的 name 为真名 | 占位名不泄漏 |
| messages 出口：工具名迟到时先缓冲参数 | 首帧缺名后补名，参数完整 |
| **messages 出口：文本抢在真名前推进**（新增） | 占位名 + 有效 id + 全部块 start/stop 配对 + 迟到名不影响参数 |
| messages 出口：无名工具收尾兜底 | 全程无名仍 flush 完整块 |
| 非字符串工具名视为缺失 | Chat/Responses/Messages 三条出口都不中断、不丢调用 |
| Anthropic 流：纯收尾帧迟到真名 | 收尾前使用真名而非占位 |
| 非流式聚合 | 脏数据下 `tool_calls.name` 仍为真名 |
| 上游全程不给 name | 兜底为 `unknown_tool` 并保留该次调用 |

`tests/role-normalize.test.js`（9 条，新增 3 条）：`normalizeRole` 映射；chat 首位/非首位 developer 合并；responses instructions 作为前缀 + system/developer 依次追加；Anthropic 出口 system/developer 提升到顶层、`messages` 角色集合只含 `user`/`assistant`、缓存断点仍挂在合并后 system 末尾；新增多条交错 system/developer 合并与空内容不产生空段、tool 轮次角色合法性。

## 4. 未验证 / 风险

- 未对运行中的 17888 实例做真实上游回归（按要求未重启服务、未改配置）；实机证据仍为 2026-11-02 的历史记录。
- `server/src/core/handler.js` 的 `toolCalls` 组装兜底属既有 dirty 改动，本代理未修改也未单独验证其边界。
- 未提交、未推送，改动仍在工作树中，需人工决定是否落成 commit（与审查报告 P4「dirty 无法按 SHA 回滚」相关）。

## 5. 2026-11-13 用户要求复验

独立复验，只验证不修改：未改源码/测试/配置/脚本，未 commit/push/stash/reset/rebase/切分支，未重启服务、未操作 launchd、未部署、未调用真实上游。执行前后 `git status --porcelain -uall` 完全一致（4 个既有 dirty 文件 + 未跟踪的测试与文档），分支仍为 `feat/gateway-observability-clean`，HEAD `f334d75d0f789c19dc0b41927249821168d99b26`。

环境：node v24.14.0，npm 11.15.0。完整日志（系统临时目录，未入仓）：`/tmp/gw-verify-e4zFHD/`。

### 5.1 测试入口核对（先只读）

- 根 `package.json`：`"test": "node --test tests/*.test.js"`，即根测试就是服务端测试入口。
- `server/package.json` **不存在**；`server/` 下只有 `src/`（`app.js`、`index.js`、`adapters/`、`core/`、`config/`、`middleware/`、`routes/`、`security/`、`upstreams/`），无任何 `test/`、`tests/`、`__tests__` 目录。
- `ui/package.json` 只含 `dev`/`build`/`preview`，无测试脚本。
- 结论：**没有独立于根测试的服务端测试入口**。服务端代码由根 `tests/` 覆盖，证据：`tests/*.test.js` 共 51 个文件，其中 35 个直接 `import '../server/src/...'`；如 `tests/gateway.test.js` 通过 `createApp` + `loadConfig` 拉起网关并监听端口跑协议链路。因此第 3 步无额外命令可跑，未臆造 `npm test` 之外的入口。

### 5.2 实际命令与结果

| # | 命令原文 | 退出码 | 结果 | 日志 |
| --- | --- | --- | --- | --- |
| 1 | `node --test tests/stream-tool-name.test.js tests/role-normalize.test.js tests/gateway.test.js` | 0 | tests 130 / pass 130 / fail 0 / skipped 0 / duration_ms 7175.6 | `/tmp/gw-verify-e4zFHD/step1-targeted.log` |
| 1 | 达标输出片段 | — | `ℹ tests 130` `ℹ pass 130` `ℹ fail 0` | `/tmp/gw-verify-e4zFHD/step1-targeted.exit` |
| 2 | `node --test tests/*.test.js` | 0 | tests 589 / suites 1 / pass 589 / fail 0 / cancelled 0 / skipped 0 / todo 0 / duration_ms 7310.97 | `/tmp/gw-verify-e4zFHD/step2-full.log` |
| 3 | （无独立服务端入口，见 5.1） | — | 未额外执行；服务端覆盖已由第 2 步 51 个测试文件、589 条用例承担 | 同上 |
| 4 | `npm --prefix ui run build` | 0 | `✓ 79 modules transformed.` / `dist/assets/index-DPWxUJxk.js 346.62 kB │ gzip: 111.06 kB` / `✓ built in 304ms` | `/tmp/gw-verify-e4zFHD/step4-ui-build.log` |
| 5 | `git diff --check` | 0 | 无输出（无空白错误/冲突标记） | `/tmp/gw-verify-e4zFHD/step5-diff-check.log`（0 字节） |

补充只读核对（不构成验收项）：

- 未跟踪的 `tests/stream-tool-name.test.js`、`tests/role-normalize.test.js` 行尾空白计数均为 0（`git diff --check` 不覆盖未跟踪文件）。
- `git diff --stat`：`normalize.js 76`、`stream.js 215`、`agent2api.js 82`、`handler.js 11`，共 4 文件 +287/−97，与接手时一致；其中 `agent2api.js`、`handler.js` 的差异属既有 dirty，**不计入本次改动**。

### 5.3 测试隔离（是否触碰真实 provider 配置 / 真实上游）

- 全量测试通过 HTTP 打到本机临时服务，上游为 `tests/fake-upstream.js`（express 假上游）与各用例内 `server.listen(0, '127.0.0.1')` 起的临时回环服务；`tests/*.test.js` 中出现的 `https://...` 上游地址均为 `example.invalid` / `*.invalid` / `a.com` 之类断言用的字面量，不发起真实请求。
- 配置写入隔离：用例统一用 `configPath: path.join(dir, 'providers.json')` 指向 `os.tmpdir()` 临时文件；`tests/gateway.test.js` 另有一条自检用例「隔离保护：测试全程不应写到真实的 config/providers.json」并在本次运行中通过（输出含 `✔ 隔离保护`）。
- 运行前后 `config/providers.json` 的 sha256 均为 `4aa21b1e...e63e8bb4`，mtime 仍为 11-04 15:09，未被测试污染。
- MGW sidecar 用例把上游强制指向 `http://127.0.0.1:<临时端口>`（`LOCAL_LLM_GATEWAY_MGW_UPSTREAM`），非生产 `api-gateway.merge.dev`；本次输出中 sidecar/分流用例均 pass。
- 结论：本次所有命令均未使用真实 provider 配置、未调用真实上游，因此按期执行，无需中止。

### 5.4 本次未覆盖范围

- 未对运行中的 17888 实例做真实上游回归；未重启服务、未验证 launchd 状态。
- 未跑 Playwright E2E（`npm run test:e2e` 会启动浏览器与 UI 服务，不在本次授权命令内）；UI 仅验证到 `vite build` 成功，未验证运行时页面行为。
- 未用真实 OpenAI/Anthropic SDK 客户端做互操作验证；`sdk-compat.test.js` 覆盖的是协议形状级兼容，非真实 SDK 版本矩阵。
- `server/src/core/agent2api.js`、`server/src/core/handler.js` 的既有 dirty 改动仍未经本次独立验证（其所属用例在全量中通过，但差异内容未逐行复核）。
- 未验证真实故障转移下的长连接/超时边界（依赖时间与计时的用例仅在本地回环观测）。

### 5.5 复验结论

5 条要求命令实际执行 4 条（第 3 条因无独立入口不适用），退出码全为 0；测试输出包含 `pass`（130 / 589，fail 0），构建输出包含 `built in`，`git diff --check` 干净，工作树状态与执行前一致，无源码改动。本次复验通过。
