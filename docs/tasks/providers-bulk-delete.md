# Providers 批量删除

## 1. 目标
Providers 工具栏支持勾选多条或全选当前筛选结果；只确认一次，取消不发删除请求，确认只删除列出的条目并清理对应路由。

## 2. 验收
快速验证：
```bash
export CI=1; node --test tests/provider-delete.test.js && npm run test:e2e -- --grep "Providers 删除"
```
预期：退出码 0。CI=1 使用现有 Chromium headless shell（本机未安装 Chrome），使用临时网关，不操作实际 provider。

## 3. 现场状态
- 仓库：/Users/xiaoxu/Documents/WorkSpace/llm-local
- 分支：feat/gateway-observability-clean，起点 f334d75
- 现场状态：99 个文件有未提交改动，属于现场状态，不得 stash/reset

## 4. 取舍
沿用已有单条删除接口和路由清理逻辑；按筛选范围选择，切换筛选清空选择，部分失败不回滚已删除项。外部 _tasks 无写权限，按用户确认改用 docs/tasks。

## 5. 边界
只改 Providers 管理界面和隔离测试，不更改实际配置，不提交或推送。第 6 节自动清单与第 7 节的现场状态是全仓快照，包含任务开始前的既有改动。

## 6. 交付

- [x] 改动文件清单
- [x] 验收命令输出（命令原文 + 退出码 + 关键输出）
- [x] 未覆盖项说明（见第 7 节「未覆盖与下一步」）

### 6.1 改动文件清单（自动回填 2026-12-12 11:51:59）

| 状态 | 文件 |
| --- | --- |
| 改 | `CHANGELOG.md` |
| 改 | `README.md` |
| 改 | `config/providers.example.json` |
| 改 | `"docs/CLIProxyAPI\351\233\206\346\210\220.md"` |
| 改 | `docs/_scan.json` |
| 改 | `"docs/\346\216\245\345\217\243\350\247\204\350\214\203.md"` |
| 改 | `"docs/\351\241\271\347\233\256\347\264\242\345\274\225.md"` |
| 改 | `scripts/codex-quota.mjs` |
| 改 | `scripts/docs-index.mjs` |
| 改 | `scripts/docs-index/file-purposes.mjs` |
| 改 | `scripts/gateway-foreground.sh` |
| 改 | `scripts/health-check.ps1` |
| 删 | `scripts/mgw_proxy_start.vbs.disabled` |
| 改 | `scripts/start-background.ps1` |
| 改 | `scripts/start-background.sh` |
| 改 | `scripts/start-dev-with-proxy.ps1` |
| 改 | `scripts/start-with-proxy.ps1` |
| 改 | `scripts/start.ps1` |
| 改 | `scripts/stop.ps1` |
| 改 | `scripts/stop.sh` |
| 改 | `server/src/adapters/normalize.js` |
| 改 | `server/src/adapters/stream.js` |
| 改 | `server/src/config/loader.js` |
| 改 | `server/src/core/agent2api.js` |
| 改 | `server/src/core/fingerprint.js` |
| 改 | `server/src/core/handler.js` |
| 改 | `server/src/core/health.js` |
| 改 | `server/src/core/healthReport.js` |
| 改 | `server/src/core/modelCatalog.js` |
| RM | `server/src/core/mgw-proxy.js -> server/src/core/python-egress.js` |
| 改 | `server/src/core/router.js` |
| 改 | `server/src/index.js` |
| 改 | `server/src/routes/admin.js` |
| 改 | `server/src/routes/catalog.js` |
| 改 | `server/src/routes/fingerprint.js` |
| 改 | `server/src/routes/transfer.js` |
| 改 | `server/src/routes/v1.js` |
| 改 | `server/src/upstreams/balance.js` |
| 改 | `server/src/upstreams/request.js` |
| 改 | `tests/fingerprint.test.js` |
| 改 | `tests/fleet-health.test.js` |
| 改 | `tests/health-persistence.test.js` |
| 改 | `tests/health.test.js` |
| 改 | `tests/model-catalog.test.js` |
| 改 | `tests/network-settings.test.js` |
| 改 | `tests/proxy-start-scripts.test.js` |
| RM | `tests/mgw-proxy-e2e.test.js -> tests/python-egress-e2e.test.js` |
| RM | `tests/mgw-proxy-env.test.js -> tests/python-egress-env.test.js` |
| RM | `tests/mgw-proxy-security.test.js -> tests/python-egress-security.test.js` |
| 改 | `tests/router.test.js` |
| 改 | `tests/transfer.test.js` |
| 改 | `ui/src/api.js` |
| 改 | `ui/src/components/SiteCards.jsx` |
| 改 | `ui/src/components/routes/CreateModelDialog.jsx` |
| 改 | `ui/src/components/routes/ModelCard.jsx` |
| 改 | `ui/src/modelOrder.js` |
| 改 | `ui/src/pages/Agent2ApiPage.jsx` |
| 改 | `ui/src/pages/FingerprintPage.jsx` |
| 改 | `ui/src/pages/FreeRadarPage.jsx` |
| 改 | `ui/src/pages/ObservePage.jsx` |
| 改 | `ui/src/pages/OverviewPage.jsx` |
| 改 | `ui/src/pages/ProvidersPage.jsx` |
| 改 | `ui/src/pages/RoutesPage.jsx` |
| 改 | `ui/src/pages/SettingsPage.jsx` |
| 改 | `ui/src/pages/TestConsolePage.jsx` |
| 改 | `ui/src/providerForm.js` |
| 改 | `ui/src/routeChain.js` |
| 改 | `ui/src/styles.css` |
| RM | `vendor/mgw_proxy.py -> vendor/python_egress.py` |
| 新增未跟踪 | `"docs/tasks/20261102-1430-\347\275\221\345\205\263\346\265\201\345\274\217\345\267\245\345\205\267\345\220\215\350\242\253\347\251\272\344\270\262\346\261\241\346\237\223.md"` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/REPORT.md` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog-after-bottom.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog-after-top.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog-fixed-bottom.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog-fixed-top.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog-scrolled-bottom.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/dialog.png` |
| 新增未跟踪 | `docs/tasks/create-model-dialog-layout/shots/page-full.png` |
| 新增未跟踪 | `docs/tasks/gateway-protocol-optimization/REPORT.md` |
| 新增未跟踪 | `docs/tasks/gateway-recent-review/REPORT.md` |
| 新增未跟踪 | `docs/tasks/providers-bulk-delete.md` |
| 新增未跟踪 | `docs/tasks/route-entry-identity/REPORT.md` |
| 新增未跟踪 | `docs/tasks/task-done.ps1` |
| 新增未跟踪 | `docs/tasks/task.ps1` |
| 新增未跟踪 | `server/src/security/redact.js` |
| 新增未跟踪 | `tests/agent2api-protocols.test.js` |
| 新增未跟踪 | `tests/e2e/providers-delete.spec.js` |
| 新增未跟踪 | `tests/e2e/route-entry-identity.spec.js` |
| 新增未跟踪 | `tests/python-egress-integration.test.js` |
| 新增未跟踪 | `tests/python-egress-routing.test.js` |
| 新增未跟踪 | `tests/reasoning-defaults-api.test.js` |
| 新增未跟踪 | `tests/reasoning-defaults-integration.test.js` |
| 新增未跟踪 | `tests/reasoning-defaults.test.js` |
| 新增未跟踪 | `tests/redact-secrets.test.js` |
| 新增未跟踪 | `tests/role-normalize.test.js` |
| 新增未跟踪 | `tests/route-entry-identity.test.js` |
| 新增未跟踪 | `tests/stream-tool-name.test.js` |
| 新增未跟踪 | `tests/transfer-api.test.js` |
| 新增未跟踪 | `ui/src/routeIdentity.js` |

### 验收命令输出（自动回填 2026-12-12 11:51:59）

- 命令：`export CI=1; node --test tests/provider-delete.test.js && npm run test:e2e -- --grep "Providers 删除"`
- 退出码：0
- 结论：✅ 通过
- 输出末尾（最多 20 行）：

```
vite v5.4.21 building for production...
transforming...
✓ 80 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.41 kB │ gzip:   0.28 kB
dist/assets/index-Vhkju_Jv.css   49.90 kB │ gzip:   9.54 kB
dist/assets/index-BJFBNEu9.js   360.79 kB │ gzip: 116.36 kB
✓ built in 325ms

Running 4 tests using 1 worker

(node:6212) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
(Use `node --trace-warnings ...` to show where the warning was created)
  ✓  1 tests/e2e/providers-delete.spec.js:32:1 › Providers 删除：跨视图多选，取消无请求，确认一次只删除所选并清理路由 (559ms)
  ✓  2 tests/e2e/providers-delete.spec.js:75:1 › Providers 删除：搜索和状态筛选重置选择，全选只删除当前匹配项 (366ms)
  ✓  3 tests/e2e/providers-delete.spec.js:98:1 › Providers 删除：部分失败继续处理，只保留失败项供重试 (345ms)
  ✓  4 tests/e2e/providers-delete.spec.js:117:1 › Providers 删除：原更多菜单只删除本条，不带上已勾选的其他条目 (311ms)

  4 passed (2.0s)
```

## 7. 交接
### 当前状态
- 仓库：/Users/xiaoxu/Documents/WorkSpace/llm-local
- 分支：feat/gateway-observability-clean
- 改到哪个文件：CHANGELOG.md、README.md、config/providers.example.json、"docs/CLIProxyAPI\351\233\206\346\210\220.md"、docs/_scan.json 等 99 个
- 现场 dirty：99 个文件有未提交改动，属于现场状态，不得 stash/reset

### 已完成
- ui/src/pages/ProvidersPage.jsx:363、521、739：统一删除确认、全选和筛选，修复视图切换。ui/src/components/SiteCards.jsx:26、74：站点、单条勾选；ui/src/styles.css:378：工具栏、卡片和清单布局。
- tests/e2e/providers-delete.spec.js:32、75、98、117：跨视图、取消与路由清理、筛选、失败重试和单条删除回归。首次验收退出码 0，服务端 4 通过，前端构建通过，浏览器 4 通过。

### 未覆盖与下一步
未做大批量性能测试，未在真实配置上执行删除。复验执行第 2 节命令。
收尾回填：2026-12-12 11:51:59
