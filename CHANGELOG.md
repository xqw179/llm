# 变更记录

## 0.2.0 — 2026-10-19

本版主题：**把失败信号接回决策**，并砍掉与网关定位无关的旁支。

### 新增

- **稳定性体检**（首页）：按 `(provider, model)` 汇总失败率，样本 ≥ 10 次且失败率
  ≥ 20% 时提示；同时列出「只有单候选」和「无可用候选」的模型。数据来自真实请求，
  不依赖定时探活。
- **一键诊断包**：`GET /api/diagnostics`，面板「运行状态」卡可直接下载。包含运行时、
  网络设置（含真实生效的 `NO_PROXY`）、健康快照、失败率告警、路由冗余、最近 100 条
  请求日志和脱敏配置。凭据全部走掩码，可直接外发。
- **provider 级出站策略** `network: inherit | direct | proxy`：`direct` 的主机会在启动时
  写入 `NO_PROXY`，`proxy` 会覆盖手工白名单。用于「代理节点对某上游直接 RST / 返回
  Cloudflare 403，但本机直连正常」的场景。改动需重启网关生效。
- **健康与冷却持久化**：落盘到 `config/providers.health.json`，原子写、7 天过期、
  退出前 flush。重启不再把「昨天一直挂的 provider」一笔勾销。

### 修复

- **mgw 反代忽略 NO_PROXY**：改用 `http.client` 后丢了 `urllib` 的 `proxy_bypass`，
  回环上游在配了代理时稳定 502。已补主机 / 后缀 / 通配匹配。
- **http 上游经代理必失败**：原先无条件 `HTTPSConnection + set_tunnel`，对 `http://`
  上游等于在隧道里套 TLS。改为绝对 URI 直接请求代理，并显式设置 `Host`。
- **健康快照文件名冲突**：固定 `health.json` 会让同一临时目录下上一次运行/测试的
  冷却状态泄漏到下一次。改为 `<config>.health.json`。

### 移除

- **CowAgent sidecar（9899）**：删除 `server/src/core/cowagent-proxy.js`、启动/自愈/
  停止逻辑、`gateway.cowagent_enabled` 配置与面板开关，以及 `vendor/cowagent`
  （1410 个文件 / 21MB）。需要 agent 编排时应在网关外运行，通过 `/v1` 复用路由、
  冷却和用量统计。
- 配置加载时丢弃 `cowagent_enabled`，旧配置无需改动即可启动。

### 测试

- `npm test` 374 项全绿（此前长期 361/363）。
- 新增：失败率告警与路由冗余、诊断包脱敏、健康快照往返恢复、provider 网络策略推导。

### 升级提示

- `npm run ui:build` 后重启网关；`network` 与 `proxy_bypass` 在启动时转成 `NO_PROXY`。
- 如果面板提示「模型只有单候选」，说明该模型没有故障转移能力，建议补一个备用 provider。
