# REPORT：新增模型路由弹窗「挂载站点」列表格式错乱

- 任务书：`/Users/xiaoxu/Documents/WorkSpace/_tasks/20261127-1150-llm-local：修复新增模型路由弹窗站点列表格式错乱.md`
- 仓库 / 分支：`/Users/xiaoxu/Documents/WorkSpace/llm-local` · `feat/gateway-observability-clean`
- 日期：2026-11-27
- 派发方式：3 个子代理并行（A 静态根因 / B 线上实测 / C git 历史与影响面）。为避免并行写同一文件，各写独立分报告，由主会话合并为本文件；三份原文完整附在文末「子报告原文」。
- 现场约束：仓库原有 53 个未提交改动，全程未 stash/reset；子代理全程只读，未重启网关、未写部署目录。

## 1. 结论

**根因（三个子代理 + 主会话复跑，结论一致）**：`ui/src/styles.css:194` 的 `.create-pick-list` 是 `flex-direction: column` + `max-height: 260px` + `overflow-y: auto` 的限高纵向 flex 容器。它的子项 `.create-pick-group`（:195）没写 `flex-shrink: 0`，默认会被压缩；而分组自身的 `overflow: hidden` 又让 flex 的最小高度保护（`min-height: auto`）失效。站点分组达到 5 个后内容超过 260px，分组被等比压扁到 11–22px，成员行整块被裁掉，只剩带边框圆角的分组头，看起来就是一条条输入框。

| 用户看到的现象 | 解释 |
| --- | --- |
| 每个站点是一条像输入框的窄条 | 分组被压到 11–22px，只剩 1px 边框 + 7px 圆角 + 面板底色的外壳（和输入框外观相同） |
| 成员行文字被裁切、上下重叠 | 分组 `overflow: hidden` 把越界的成员行裁掉，只零星露出半截 |
| 列表底部截断且滚不动 | 压扁后总高正好填满 260px，`scrollHeight == clientHeight`，容器认为没有溢出，不出滚动条 |

- **不是最近改坏的**：`CreateModelDialog.jsx` 与 `.create-*` 规则同来自仓库根提交 `4dff4f1`（2026-09-24），之后零修改。4 个分组时刚好放得下，5 个分组起开始被压扁；线上现在有 11 个分组，所以现在才暴露。
- **影响面只有这一个弹窗**（`CreateModelDialog.jsx:52-75`）。没有 `.modal-card label` 这类宽选择器误伤；`.trust-list` / `.chips-scroll` / `.import-warnings` 虽然也是限高容器，但不是纵向 flex，实测滚动正常。
- **线上 = 工作区**：17888 的 CSS/JS 与部署目录、修复前工作区 `ui/dist` 哈希相同，所以改工作区再构建同步即可修好线上。
- **现有测试零覆盖**：唯一的 e2e spec 走的是 `.model-chip` → `.confirm-card` 建路由路径，从没打开过这个弹窗。

## 2. 修复（已改，未提交、未部署）

唯一改动：`ui/src/styles.css:195`

```diff
 .create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }
-.create-pick-group { background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
+/* flex-shrink 与上一行的 max-height + overflow-y 配套：限高的纵向 flex 里子项默认会被压扁
+   （分组自身 overflow:hidden 又取消了最小高度保护），5 个分组起成员行就会被裁掉且列表滚不动。 */
+.create-pick-group { flex-shrink: 0; background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
```

`flex-shrink: 0` 与 `max-height: 260px` + `overflow-y: auto` 是配套的：前者让分组保持自然高度，后者让超出部分真正可滚动。只改前者或去掉后者都会再出问题，所以加了注释。

## 3. 验证

几何体检脚本 `layout-audit-v2.mjs` 在真实浏览器里打开弹窗测量（断言见脚本头部注释），修复前、修复后用**同一个脚本**各跑一遍：

| 步骤 | 命令 | 退出码 | 关键输出 |
| --- | --- | --- | --- |
| 修复前 · 隔离实例 12 站 × 1 行 | `node /tmp/lm-audit.P5skdp/temp-instance.mjs /tmp/lm-audit.P5skdp/layout-audit-v2.mjs 12` | **1** | 分组 h=13.8–14.4px；成员越出分组 12；裁切分组 12；`canScroll=false`（scrollHeight=260 = clientHeight=260） |
| 修复前 · 线上 17888（只读） | `node /tmp/lm-audit.P5skdp/layout-audit-v2.mjs http://127.0.0.1:17888/` | **1** | 11 分组 / 22 行；越出 22；裁切 11；`canScroll=false` |
| 构建 | `npm --prefix ui run build` | **0** | `✓ built in 280ms`；产物 `index-V2e9p-8S.css` / `index-D3puIew_.js` |
| 修复后 · 隔离实例 12 站 × 1 行 | 同第一行命令 | **0** | 分组 h=60–63px；越出 0；裁切 0；scrollHeight 841 > clientHeight 260，可滚 581px；最后一项完整可见 |
| 修复后 · 隔离实例 11 站 × 3 行 | `MEMBERS=3 node /tmp/lm-audit.P5skdp/temp-instance.mjs /tmp/lm-audit.P5skdp/layout-audit-v2.mjs 11` | **0** | 11 分组 / 31 行（含「未启用」行）；分组 h=125px；全部断言 PASS |
| 单元测试 | `node --test tests/*.test.js` | **0** | tests 633 / pass 633 / fail 0 |

构建产物与线上对比（证明重新构建不会夹带别的变化）：

- CSS：按规则拆行后 `diff`，只有 `.create-pick-group` 这一条规则多了 `flex-shrink:0`。
- JS：新旧文件 `cmp -l` 差异字节数为 0（文件名 hash 变了，内容字节相同）。

关于体检脚本 v1 → v2：子代理 B 的 v1 脚本里 A2 断言会把 `.create-pick-list` 自身（设计上的滚动容器，修复后必然 scrollHeight > clientHeight）也算成裁切，修复后会误报。v2 把列表容器排除、只看纵向溢出，其余断言不变。

隔离实例说明：`temp-instance.mjs` 复用仓库自带的 `tests/e2e/start-app.mjs`（临时配置目录、随机端口），provider 的 `base_url` 指向本机无人监听的 9 端口，不产生外部请求，不读写真实配置；服务的是工作区当前的 `ui/dist`。每轮前后 `git status` 计数一致，没有副作用。

截图：`shots/dialog.png`（线上修复前，与用户截图一致）、`shots/dialog-after-top.png` / `shots/dialog-after-bottom.png`（修复后隔离实例 11 站 × 3 行，顶部 / 滚到底）。

## 4. 附带发现（未处理）

- `.create-model-card { width: 560px }`（`styles.css:186`）被后面的 `.modal-card { width: 520px }`（`styles.css:809`，同优先级、后出现）覆盖，弹窗实测 520px。`.import-card { width: 480px }` 同样被覆盖。
- 站点列表视口固定 260px，11 个分组要滚动很久才能看完。
- 用户截图地址栏是 `127.0.0.1`（80 端口），实测时 80 端口已无任何监听（`curl` exit 7）；唯一没排除的是 root 域的 pf 转发规则（无 root 权限读取）。不影响本次修复。
- 本机没有 Google Chrome，而 `playwright.config.js` 在非 CI 下强制 `channel: 'chrome'`，所以这台机器上 `npm run test:e2e` 会直接失败，需要 `CI=1` 才能用捆绑 Chromium。

## 5. 未决事项（等用户决定，均未执行）

### 5.1 同步线上

部署副本 `~/.local/share/llm-local-gateway/ui/dist` 仍是旧构建，17888 上弹窗仍是错乱的。工作区 `ui/dist` 已是新构建，只差复制过去。不需要重启网关：前端由 `server/src/app.js:217` 的 `express.static` 按请求读盘，响应头是 `Cache-Control: public, max-age=0`，刷新页面即生效。

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local && npm --prefix ui run build \
&& cp -R ~/.local/share/llm-local-gateway/ui/dist ~/.local/share/llm-local-gateway/ui/dist.bak-$(date +%Y%m%d-%H%M%S) \
&& rm -rf ~/.local/share/llm-local-gateway/ui/dist && cp -R ui/dist ~/.local/share/llm-local-gateway/ui/dist \
&& curl -s --noproxy '*' http://127.0.0.1:17888/ | grep -o 'index-[A-Za-z0-9_-]*\.\(js\|css\)'
node /tmp/lm-audit.P5skdp/layout-audit-v2.mjs http://127.0.0.1:17888/    # 期望退出码 0
```

（先 `rm -rf` 再 `cp -R` 是为了避免旧 hash 的 bundle 留在目录里；备份放在 `ui/dist.bak-<时间>`，不被静态服务命中。）

### 5.2 落成 e2e 回归 spec

骨架见文末 REPORT-C §3.4「方案 A」：`tests/e2e/create-model-dialog-layout.spec.js`，用 `startE2EApp()` + `POST /api/providers` 造 5 个不同 `base_url` 的 provider，断言成员行不越出分组、不被压扁、列表可滚到底。运行：`CI=1 npx playwright test tests/e2e/create-model-dialog-layout.spec.js`（修复前必红、修复后必绿）。

### 5.3 两项可选调整

弹窗宽度恢复 560px（提高 `.create-model-card` 选择器优先级）；站点列表视口加高（如 `max-height: min(46vh, 420px)`）。

## 6. 附录：验证脚本全文

`/tmp` 会被系统清理；脚本丢失时从这里复制。运行依赖仓库里已装的 `playwright`（devDependency）与 `chromium_headless_shell`。

### 6.1 layout-audit-v2.mjs（弹窗布局体检）

```js
#!/usr/bin/env node
/**
 * 新增模型路由弹窗 —— 布局体检 v2（真实浏览器实测）
 *
 * 用法:
 *   node layout-audit-v2.mjs [baseUrl] [--shots <dir>]
 *   默认 baseUrl = http://127.0.0.1:17888/
 *   admin key: 优先环境变量 LLGW_ADMIN_KEY，否则读部署配置的 gateway.admin_api_key
 *              (只在内存里注入浏览器 localStorage，不打印)
 *
 * 退出码: 0 = 布局正常 / 1 = 布局错乱 / 2 = 脚本自身失败（连不上、找不到元素等）
 *
 * 断言:
 *   A0 用例不空转: 至少 5 个 .create-pick-group（5 组起才会触发 flex 压缩），且至少 5 行成员
 *   A1 每个 .create-pick-item 的矩形完全位于所属 .create-pick-group 矩形内，且同组内互不重叠
 *   A2 无内容被纵向裁切:
 *      - .create-pick-group 不得 scrollHeight > clientHeight + 1
 *      - 弹窗内除 .create-pick-list（设计上的滚动容器）外，没有 overflow-y 为
 *        hidden/auto/scroll/clip 的元素发生纵向溢出
 *   A3 .create-pick-list 能滚动到底，滚到底后最后一个 .create-pick-item 完整落在列表可视矩形内
 *
 * 与 v1 的差别: v1 的 A2 把 .create-pick-list 自身（max-height + overflow-y:auto，修复后必然
 * scrollHeight > clientHeight）也算成裁切，修复后会误报；v2 把它排除，并只看纵向溢出
 * （.create-pick-name 的横向省略号是设计行为）。
 *
 * 全程只读: 只导航 / 点击「新增模型」打开弹窗 / 测量 / 截图. 不提交表单, 不点「创建路由」.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const requireFromRepo = createRequire('/Users/xiaoxu/Documents/WorkSpace/llm-local/package.json');
const { chromium } = requireFromRepo('playwright');

const CONFIG_CANDIDATES = [
  `${process.env.HOME}/.local/share/llm-local-gateway/config/providers.json`,
];

function readAdminKey() {
  if (process.env.LLGW_ADMIN_KEY) return process.env.LLGW_ADMIN_KEY;
  for (const f of CONFIG_CANDIDATES) {
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      const k = j?.gateway?.admin_api_key;
      if (typeof k === 'string' && k.length) return k;
    } catch { /* 没有这个文件就跳过 */ }
  }
  return '';
}

const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith('--'));
const shotIdx = argv.indexOf('--shots');
const SHOT_DIR = shotIdx >= 0 ? argv[shotIdx + 1] : null;
const BASE_URL = (positional[0] || 'http://127.0.0.1:17888/').replace(/\/?$/, '/');
const r1 = (n) => Math.round(n * 10) / 10;

async function main() {
  const adminKey = readAdminKey();
  if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch (e) {
    console.error(`[info] channel 'chrome' 不可用 (${e.message.split('\n')[0]}), 回退 bundled chromium headless shell`);
    browser = await chromium.launch({ headless: true });
  }
  const context = await browser.newContext({ viewport: { width: 1920, height: 1000 }, deviceScaleFactor: 1 });
  if (adminKey) {
    // 键名来自 ui/src/api.js: ADMIN_KEY_STORAGE = 'llgw_admin_api_key'
    await context.addInitScript((key) => {
      try { localStorage.setItem('llgw_admin_api_key', key); } catch { /* ignore */ }
    }, adminKey);
  } else {
    console.log('[warn] 未读取到 admin key，provider 列表可能为空');
  }

  const page = await context.newPage();
  let exitCode = 2;
  try {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.evaluate(() => { window.location.hash = 'routes'; });
    await page.waitForSelector('.model-create-btn', { timeout: 30000 });
    await page.waitForTimeout(1500); // 等 provider 列表加载完
    await page.click('.model-create-btn');
    await page.waitForSelector('.create-model-card', { timeout: 15000 });
    await page.waitForSelector('.create-pick-group', { timeout: 15000 });
    await page.waitForTimeout(500);

    const data = await page.evaluate(() => {
      const round = (b) => ({ top: r(b.top), bottom: r(b.bottom), left: r(b.left), right: r(b.right), w: r(b.width), h: r(b.height) });
      const r = (n) => Math.round(n * 100) / 100;
      const groups = [...document.querySelectorAll('.create-pick-group')].map((g, gi) => {
        const items = [...g.querySelectorAll('.create-pick-item')];
        return {
          gi,
          head: (g.querySelector('.create-pick-group-head')?.textContent || '').trim(),
          rect: round(g.getBoundingClientRect()),
          scrollH: g.scrollHeight,
          clientH: g.clientHeight,
          items: items.map((it) => ({ text: (it.textContent || '').trim().slice(0, 60), rect: round(it.getBoundingClientRect()) })),
        };
      });
      const card = document.querySelector('.create-model-card');
      const clipped = [];
      if (card) {
        for (const el of card.querySelectorAll('*')) {
          const cs = getComputedStyle(el);
          if (!/hidden|auto|scroll|clip/.test(cs.overflowY)) continue;
          if (el.scrollHeight <= el.clientHeight + 1) continue;
          clipped.push({
            tag: el.tagName.toLowerCase(),
            cls: typeof el.className === 'string' ? el.className : '',
            isList: el.classList.contains('create-pick-list'),
            overflowY: cs.overflowY,
            scrollH: el.scrollHeight,
            clientH: el.clientHeight,
          });
        }
      }
      return { groups, clipped };
    });

    // A0 用例不空转
    const itemCount = data.groups.reduce((n, g) => n + g.items.length, 0);
    const a0 = data.groups.length >= 5 && itemCount >= 5;

    // A1 成员在分组内且互不重叠
    const a1Outside = [];
    const a1Overlap = [];
    for (const g of data.groups) {
      for (const it of g.items) {
        const inside = it.rect.top >= g.rect.top - 0.5 && it.rect.bottom <= g.rect.bottom + 0.5
          && it.rect.left >= g.rect.left - 0.5 && it.rect.right <= g.rect.right + 0.5;
        if (!inside) a1Outside.push({ group: g.head, item: it.text, groupH: g.rect.h, itemTop: it.rect.top, itemBottom: it.rect.bottom, groupTop: g.rect.top, groupBottom: g.rect.bottom });
      }
      for (let i = 0; i < g.items.length; i += 1) {
        for (let j = i + 1; j < g.items.length; j += 1) {
          const a = g.items[i].rect;
          const b = g.items[j].rect;
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 0.5 && oy > 0.5) a1Overlap.push({ group: g.head, items: [g.items[i].text, g.items[j].text] });
        }
      }
    }

    // A2 无纵向裁切
    const a2GroupsClipped = data.groups.filter((g) => g.scrollH > g.clientH + 1);
    const a2OtherClipped = data.clipped.filter((c) => !c.isList);
    const listOverflow = data.clipped.find((c) => c.isList) || null;

    // A3 列表滚到底，最后一项完整可见
    const a3 = await page.evaluate(() => {
      const r1 = (n) => Math.round(n * 10) / 10; // 页面上下文内不可见 Node 侧的辅助函数
      const list = document.querySelector('.create-pick-list');
      const items = [...document.querySelectorAll('.create-pick-item')];
      if (!list || !items.length) return { ok: false, reason: '缺元素' };
      const before = list.scrollTop;
      list.scrollTop = list.scrollHeight;
      const maxScroll = list.scrollTop;
      const last = items[items.length - 1].getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      const fullyInList = last.top >= lr.top - 0.5 && last.bottom <= lr.bottom + 0.5;
      return {
        ok: fullyInList, canScroll: list.scrollHeight > list.clientHeight + 1, scrolledBy: maxScroll - before,
        listScrollH: list.scrollHeight, listClientH: list.clientHeight,
        listRect: { top: r1(lr.top), bottom: r1(lr.bottom) },
        lastItemRect: { top: r1(last.top), bottom: r1(last.bottom), h: r1(last.height) },
        lastItem: (items[items.length - 1].textContent || '').trim().slice(0, 60),
      };
    });

    if (SHOT_DIR) {
      const card = await page.$('.create-model-card');
      await page.evaluate(() => { const l = document.querySelector('.create-pick-list'); if (l) l.scrollTop = l.scrollHeight; });
      await page.waitForTimeout(200);
      if (card) await card.screenshot({ path: join(SHOT_DIR, 'dialog-bottom.png') });
      await page.evaluate(() => { const l = document.querySelector('.create-pick-list'); if (l) l.scrollTop = 0; });
      await page.waitForTimeout(200);
      if (card) await card.screenshot({ path: join(SHOT_DIR, 'dialog-top.png') });
    }

    // ---- 输出 ----
    console.log('');
    console.log(`布局体检 v2: ${BASE_URL}  ->  ${page.url()}`);
    console.log(`分组 ${data.groups.length} 个 / 成员行 ${itemCount} 行；列表 scrollHeight=${a3.listScrollH} clientHeight=${a3.listClientH} canScroll=${a3.canScroll} 滚动量=${a3.scrolledBy}`);
    console.log('分组高度(h) / 内容高(scrollH) / 可视高(clientH):');
    for (const g of data.groups) console.log(`  [${String(g.gi).padStart(2)}] ${g.head.slice(0, 28).padEnd(28)} h=${String(g.rect.h).padStart(6)}  scrollH=${String(g.scrollH).padStart(5)} clientH=${String(g.clientH).padStart(5)}${g.scrollH > g.clientH + 1 ? '  <<< 裁切' : ''}  成员 ${g.items.length}`);
    const show = (title, arr, n = 5) => {
      console.log(`  ${title}: ${arr.length}`);
      for (const x of arr.slice(0, n)) console.log(`    - ${JSON.stringify(x)}`);
      if (arr.length > n) console.log(`    ... 另 ${arr.length - n} 条`);
    };
    const asserts = [
      ['A0 至少 5 个分组且至少 5 行成员（用例不空转）', a0],
      ['A1 成员行都在所属分组内', a1Outside.length === 0],
      ['A1 同组成员行互不重叠', a1Overlap.length === 0],
      ['A2 分组不裁切内容（scrollH <= clientH）', a2GroupsClipped.length === 0],
      ['A2 弹窗内其余元素无纵向裁切（.create-pick-list 自身除外）', a2OtherClipped.length === 0],
      ['A3 列表可滚动到底且最后一项完整可见', !!a3.ok],
    ];
    if (!a0) console.log('  A0 失败: 分组太少，弹窗不会被压扁，本次运行不能证明任何事');
    show('A1 成员越出分组', a1Outside);
    show('A1 成员重叠', a1Overlap);
    show('A2 裁切内容的分组', a2GroupsClipped.map((g) => ({ group: g.head, h: g.rect.h, scrollH: g.scrollH, clientH: g.clientH })));
    show('A2 其余纵向裁切元素', a2OtherClipped);
    console.log(`  A3: ${JSON.stringify(a3)}`);
    console.log(`  参考: .create-pick-list 自身滚动溢出 ${listOverflow ? `scrollH=${listOverflow.scrollH} > clientH=${listOverflow.clientH}（设计行为，不计入 A2）` : '无'}`);
    let all = true;
    for (const [name, ok] of asserts) {
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
      if (!ok) all = false;
    }
    console.log(`\n总体: ${all ? '布局正常 (exit 0)' : '布局错乱 (exit 1)'}${SHOT_DIR ? `  截图: ${SHOT_DIR}` : ''}\n`);
    exitCode = all ? 0 : 1;
  } finally {
    await context.close();
    await browser.close();
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('SCRIPT ERROR:', e && e.stack ? e.stack : e);
  process.exit(2);
});
```

### 6.2 temp-instance.mjs（隔离实例夹具）

```js
#!/usr/bin/env node
/**
 * 隔离实例对照验证: 用仓库自带的 tests/e2e/start-app.mjs 起一个临时网关
 * (临时配置目录、随机端口、假上游)，通过管理接口造 N 个不同 base_url 的 provider
 * (每个 base_url = 一个站点分组)，然后对这个实例跑弹窗布局体检。
 *
 * 不读、不写真实配置；服务的是工作区当前的 ui/dist 构建产物。
 *
 * 用法: node temp-instance.mjs <layout-audit.mjs> [分组数=12] [--shots <dir>]
 * 退出码: 体检脚本的退出码（0 布局正常 / 1 错乱 / 2 脚本自身失败）
 */
import { spawn } from 'node:child_process';
import { startE2EApp } from '/Users/xiaoxu/Documents/WorkSpace/llm-local/tests/e2e/start-app.mjs';

const argv = process.argv.slice(2);
const AUDIT = argv[0];
const N = Number(argv[1] && !argv[1].startsWith('--') ? argv[1] : 12);
const shotIdx = argv.indexOf('--shots');
const extra = shotIdx >= 0 ? ['--shots', argv[shotIdx + 1]] : [];
if (!AUDIT) {
  console.error('usage: node temp-instance.mjs <layout-audit.mjs> [分组数] [--shots <dir>]');
  process.exit(2);
}

// start-app.mjs 已种 1 个 provider(demo)，这里再补 N-1 个站点 → 共 N 个分组。
// 环境变量 MEMBERS=k 时每个站点造 k 个 provider（同 base_url 不同 id → 同一分组 k 行成员）。
// base_url 指向本机无人监听的 9 端口: 不会产生任何外部网络请求。
const MEMBERS = Number(process.env.MEMBERS || 1);
const inst = await startE2EApp();
let code = 2;
try {
  for (let i = 1; i < N; i += 1) {
    for (let m = 0; m < MEMBERS; m += 1) {
      const pid = `layout-site-${i}${m ? `-${m}` : ''}`;
      const res = await fetch(`${inst.baseURL}/api/providers`, {
        method: 'POST',
        headers: { Authorization: 'Bearer e2e-admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: pid,
          name: `布局站 ${i}${m ? `-${m}` : ''}`,
          type: 'openai-chat',
          base_url: `http://127.0.0.1:9/site${i}/v1`,
          api_key: 'layout-test-key',
          enabled: m !== 2, // 每站第三个不启用，覆盖「未启用」徽章那一行
        }),
      });
      if (res.status !== 201) throw new Error(`POST /api/providers (${pid}) -> ${res.status} ${await res.text()}`);
    }
  }
  console.log(`[temp-instance] 已启动隔离实例 ${inst.baseURL}，站点数 ${N}，每站 ${MEMBERS} 个 provider`);
  // 必须异步启动: 临时网关和本脚本在同一个 Node 进程/事件循环里，spawnSync 会把它卡死，
  // 浏览器的请求永远得不到应答（表现为 page.goto 超时）。
  const child = spawn(process.execPath, [AUDIT, inst.baseURL, ...extra], {
    stdio: 'inherit',
    env: { ...process.env, LLGW_ADMIN_KEY: 'e2e-admin-key' },
  });
  code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (status) => resolve(status ?? 2));
  });
} finally {
  await inst.close();
}
console.log(`[temp-instance] 隔离实例已关闭，体检退出码 ${code}`);
process.exit(code);
```

---

# ================ 以下为三份子报告原文（未改动） ================

# REPORT A — 静态根因：新增模型路由弹窗「挂载站点」列表格式错乱

- 范围：仅当前工作区源码（`ui/src/…`）。不看 git 历史、不访问运行实例、不跑浏览器。
- 排查对象：`ui/src/components/routes/CreateModelDialog.jsx`（88 行）、`ui/src/providerGroups.js`、`ui/src/styles.css`（1028 行）。
- 结论先行：**这是纯 CSS 的 flex 收缩问题，不是 DOM 结构错位。** `.create-pick-list` 是 `flex-direction: column` 的纵向 flex 容器，且被 `max-height: 260px` 封顶；但要放进来的 12 个 `.create-pick-group` 自然总高约 1097px。纵向 flex 默认 `flex-shrink: 1`，于是 12 个分组被等比压扁到平均 14.3px 高（分组头本身就要 28px），由 `.create-pick-group` 的 `overflow: hidden` 把溢出的分组头和成员行整块裁掉。分组的 `border: 1px solid var(--border)` + `border-radius: 7px` + `background: var(--panel-2)` 因此退化成一条大约 30px 高、带边框圆角的窄条 —— 看起来就是一个输入框。
- 置信度：高（三个现象都能用同一条机制 + 可复算的数字解释）。

---

## 1. 相关选择器清单（`ui/src/styles.css`）

### 1.1 直接命中弹窗自身 / 遮罩

| 文件:行号 | 规则原文 |
| --- | --- |
| `ui/src/styles.css:803-808` | `.modal-backdrop { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,0.55); display: flex; align-items: flex-start; justify-content: center; padding: 10vh 16px 16px; overflow-y: auto; }` |
| `ui/src/styles.css:809-813` | `.modal-card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 16px; width: 520px; max-width: 100%; box-shadow: 0 8px 32px rgba(0,0,0,0.4); }` |

`.modal-backdrop` 的证据：JSX 里弹窗根就是 `<div className="modal-backdrop">`（`CreateModelDialog.jsx:25`），所以 `display: flex; align-items: flex-start; overflow-y: auto` 全部生效。**注意 `align-items: flex-start`**：卡片不会被这条拉伸，`flex-shrink` 也不会在这里发生（卡片在交叉轴上）。这条只影响「弹窗整体能否在视口里滚动」，不参与本次三个现象。

### 1.2 「新增模型弹窗」专属块（`styles.css:185-204`）

| 文件:行号 | 规则原文 | 是否参与本次故障 |
| --- | --- | --- |
| `186` | `.create-model-card { width: 560px; }` | 否（只是加宽，与 `.modal-card` 的 520px 同优先级、后出现，覆盖成功） |
| `187` | `.create-model-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }` | 否 |
| `188` | `.create-model-head h3 { margin: 0; font-size: 15px; }` | 否 |
| `189` | `.create-model-hint { color: var(--muted); font-size: 12.5px; line-height: 1.6; margin: 0 0 14px; }` | 否 |
| `190` | `.create-model-label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin: 12px 0 5px; }` | 否（但见 §1.5：`<label>` 本身很干净，没有被全局 `input` 规则污染） |
| `191` | `.create-model-label .observe-hint { font-weight: 400; margin-left: 6px; }` | 否 |
| `192` | `.create-model-card input.invalid { border-color: var(--err); }` | 否 |
| `193` | `.create-model-error { color: var(--err); font-size: 12px; margin-top: 4px; }` | 否 |
| `194` | `.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }` | **是（根因，现象 1+3）** |
| `195` | `.create-pick-group { background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }` | **是（根因，现象 1+2+3）** |
| `196` | `.create-pick-group-head { font-size: 11.5px; font-weight: 600; padding: 6px 10px; border-bottom: 1px solid var(--border); color: var(--muted); }` | 是（受害者：被裁切，且自己不定高） |
| `197` | `.create-pick-item { display: flex; align-items: center; gap: 8px; padding: 6px 10px; cursor: pointer; font-size: 12.5px; }` | 是（受害者：被裁切/重叠） |
| `198` | `.create-pick-item:hover { background: rgba(255,255,255,0.03); }` | 否 |
| `199` | `.create-pick-item.on { background: rgba(160,140,201,0.1); }` | 否 |
| `200` | `.create-pick-item.disabled { opacity: 0.45; cursor: not-allowed; }` | 否 |
| `201` | `.create-pick-item input[type="checkbox"] { accent-color: var(--accent); width: 14px; height: 14px; flex-shrink: 0; }` | 否（但它决定了成员行高度下限 ≈29.5px） |
| `202` | `.create-pick-name { font-family: var(--mono, ui-monospace, monospace); font-size: 11.5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }` | 否（只做横向省略） |
| `203` | `.create-model-actions { justify-content: flex-end; margin-top: 16px; gap: 8px; }` | 否 |
| `204` | `.create-model-actions .observe-hint { margin-right: auto; }` | 否 |

**关键：这一整块里没有任何 `flex-shrink: 0` / `flex: none` / `min-height` 的兜底。** `.create-pick-group`（195）和 `.create-pick-group-head`（196）、`.create-pick-item`（197）都只声明了 padding / border / 背景，没有为「被塞进一个高度受限的纵向 flex 容器」做任何防护。

### 1.3 全局 / 祖先 / 宽松选择器（逐一确认是否误伤）

我通读了全部 1028 行（并用脚本把 632 条规则解析出来按选择器过滤），能命中这些元素的选择器只有以下这些：

| 文件:行号 | 规则原文 | 命中什么 | 判定 |
| --- | --- | --- | --- |
| `16` | `* { box-sizing: border-box; }` | 全部元素 | 无关（只是让 `padding` 计入高度；正因为它是 `border-box`，分组高度被压缩时内容区会更小） |
| `84` | `.badge { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 12px; }` | `.badge.muted`（`未启用`） | 无关（行内块，高约 17px，不撑高也不裁切） |
| `88` | `.badge.muted { background: rgba(139,147,163,0.15); color: var(--muted); }` | 同上 | 无关 |
| `90-93` | `input, select, textarea { background: var(--panel-2); border: 1px solid var(--border); color: var(--text); padding: 6px 8px; border-radius: 4px; font-size: 13px; }` | 只命中 `input`（模型 ID 框、checkbox） | **不命中 `.create-pick-group`**（它是 `div`）。`.create-pick-item input[type=checkbox]`（201）在其后并覆盖 width/height，checkbox 正常 |
| `106` | `.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }` | 只有 `.row.create-model-actions` | 无关（底部按钮行正常） |
| `109` | `.form-grid label { … }` | 需祖先 `.form-grid` | 不命中（弹窗里没有 `.form-grid`） |
| `308-310` | `.providers-page .modal-card { background: var(--provider-bg); border-color: var(--provider-border); color: var(--provider-text); }` | 需祖先 `.providers-page` | **不命中**：弹窗由 `RoutesPage` 渲染（`RoutesPage.jsx:641-643`），其根是 `<div>`（`RoutesPage.jsx:520`），挂在 `<main className="main">`（`App.jsx:213`）下，链上没有 `.providers-page`。即便命中，也只是一组颜色，不影响盒模型 |
| `311-312` | `.providers-page .modal-card input, .providers-page .modal-card select { … }` | 同上 | 不命中（且只改颜色） |
| `441` | `.observe-hint { color: var(--muted); font-size: 12px; }` | `已选`、底部提示 | 无关 |
| `483` | `.type-chip { display: inline-block; padding: 1px 7px; border-radius: 9px; font-size: 11px; white-space: nowrap; }` | 成员行里的类型 chip | 无关（行内块，`white-space: nowrap` 只影响横向） |
| `489-491` | `.type-chip--openai-chat / --openai-responses / --anthropic-messages` | 同上 | 无关（纯颜色） |
| `515` | `.modal-card.scan-dialog { … }` | 需同时有 `.scan-dialog` | 不命中（`.create-model-card` 没有该类） |
| `594` | `.modal-card.agent2api-dialog { … }` | 需同时有 `.agent2api-dialog` | 不命中 |

**明确排除的「宽选择器误伤」假设**：全表**不存在** `.modal-card > *`、`.modal-card div`、`.modal-card label`、`.modal-card > div`、`.create-pick-list > *`、`.create-pick-group > *`、裸 `label { … }`、裸 `div { … }`、`input[type=checkbox] { … }`（无父选择器）这类规则。脚本断言通过：`ui/src/styles.css` 中 `.create-pick-group {` 与 `.create-pick-list {` 各只出现一次，`min-height` 在 `.create-pick-list` 块内**不出现**。唯一的两条宽元素选择器是 `16` 行的 `*`（box-sizing）和 `90` 行的 `input, select, textarea`（不含 `div`/`label`/`span`）。

另已确认：`styles.css` 是全站唯一样式表（`find` 只找到 `ui/src/styles.css` 和构建产物 `ui/dist/assets/index-Cdz3IfeD.css`）；`ui/src/main.jsx:4` 只有一句 `import './styles.css'`；`ui/index.html` 无 `<style>`、无 CDN 链接；`ui/src` 全目录无 `insertRule` / `adoptedStyleSheets` / 内联 `<style>`。构建产物 `ui/dist/assets/index-Cdz3IfeD.css` 中的 `.create-pick-list` / `.create-pick-group` 规则与源码**逐字节等价**（我解析比对过），所以 dev 与 dist 表现一致，不存在「构建时丢规则」的可能。

### 1.4 `.type-chip` / `.badge.muted` / `.observe-hint` / `.row` 的最终生效值

| 元素 | 最终 display | 高度来源 | overflow | 结论 |
| --- | --- | --- | --- | --- |
| `span.type-chip` | `inline-block`（483） | 11px 字 + `1px 7px` padding → 约 17px | `visible` | 正常 |
| `span.badge.muted` | `inline-block`（84） | 12px 字 + `2px 8px` padding → 约 17px | `visible` | 正常 |
| `span.observe-hint` | `inline`（441 只给颜色字号） | 行盒 | `visible` | 正常 |
| `div.row.create-model-actions` | `flex` + `flex-wrap: wrap`（106） | 内容撑开 | `visible` | 正常 |

这三个元素本身都是**正常的**，它们只是被祖先（`.create-pick-group`）的裁切连累。

### 1.5 JSX 结构本身的问题（结论：结构没错，CSS 假设与结构不匹配的地方在「高度」而非「层级」）

- DOM 层级与 CSS 选择器**完全对得上**：`div.create-pick-list > div.create-pick-group > (div.create-pick-group-head + label.create-pick-item*)`，`label` 内是 `input + span.type-chip + span.create-pick-name + span.badge.muted`。CSS 里 194→195→196→197→201/202 的父子关系与之一一匹配，没有「CSS 是给旧内联结构写的」的迹象。
- `div` 包 `label` 是合法的（`label` 是 phrasing content，可以出现在 `div` 里），不存在隐式重排。
- **唯一的结构性欠账**：JSX 里 `.create-pick-group` 是 `.create-pick-list` 的**直接 flex 子项**，而 CSS 从没给它（和它的内部行）加过「不许被压扁」的声明。也就是说，**CSS 是按「普通块级堆叠 + 父级滚动」写的，但 `display: flex` 让子项变成了可收缩的 flex item**——这就是「CSS 期望与 DOM 实际结构不一致」的具体形态：不是多一层少一层，而是同一个结构在 flex 布局下语义不同。

### 1.6 分组头为什么显示站点域名（`providerGroups.js`）

`groupProviders()` 先把 provider 按 `siteKeyOf()` 归一化后的 base_url 分组（`providerGroups.js:110-117`），然后给组起名（`providerGroups.js:126-134`）：

```js
const names = new Set(sorted.map((m) => cleanSiteName(m.name)).filter(Boolean));   // :129
const uniformName = names.size === 1 ? [...names][0] : null;                       // :130
const hostName = (() => { try { return new URL(key).host || key; } catch { return key; } })(); // :131
return { key, name: uniformName || hostName, … };                                  // :132-134
```

规则：**组内成员的 name 去掉 `(副本)/(anthropic)/(responses)/(claude)` 后缀后如果完全一致，用该 name；否则退回 `base_url` 的 host。**

对着当前 `config/providers.json`（22 条 / 12 个站点，只统计数据，不含任何 key）验算：

| 站点 | 成员 | 组内 name 集合 | 结果 |
| --- | --- | --- | --- |
| `xqapi.com` | `x` / `x (副本)` / `xqapi.com` | {x, x, xqapi.com} 不一致 | → host `xqapi.com` |
| `api.commandcode.ai` | `commond` / `commond-responses` / `commond-anthropic` | {commond, commond-responses, commond-anthropic} 不一致（`cleanSiteName` 只剥 `(anthropic)` 这种括号形式，剥不掉 `-anthropic` 连字符形式） | → host `api.commandcode.ai` |
| `1pkapi.com` | `1pkapi.com` / `皓月` | 不一致 | → host `1pkapi.com` |
| `api.atria-asi.ai` | `atria-responses` / `atria-anthropic` | 不一致 | → host `api.atria-asi.ai` |
| `api.pie-xian.com` | `小水管` / `小水管 (副本)` / `小水管 (anthropic)` | 三者都 clean 成 `小水管` → 一致 | → `小水管` |

这与现象里列出的分组头（小水管 / xxapi.com / 1pkapi.com / atria / api.commandcode.ai）一致：**域名出现在分组头是 `groupProviders` 的预期退化行为，不是 bug，与格式错乱无关。** 这条只解释「为什么头里是域名」，不参与三个渲染现象。

---

## 2. 根因结论与证据链

### 2.1 一条机制解释全部三个现象

链条（每一步都可指到 文件:行号）：

1. **容器是纵向 flex 且高度被封顶**：`.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; }`（`styles.css:194`）。
   → 主轴是纵向；`max-height: 260px` 使内容可用主轴尺寸上限为 260px（box-sizing: border-box，见 `styles.css:16`）；`overflow-y: auto` 只是给了滚动条，**并不阻止子项收缩**。
2. **子项没有 `flex-shrink: 0`**：`.create-pick-group`（`styles.css:195`）只声明 `background / border / border-radius / overflow`，没有 `flex` 或 `flex-shrink` 或 `min-height`。因此每个分组使用规范初始值 `flex-shrink: 1`。
3. **内容总高远超 260px**：按当前数据 12 个分组、每组 1–3 个成员（合计 22 条）：
   - 分组头自然高 ≈ `6 + 6` padding + ≈16px 行盒（11.5px 字） = **≈28px**
   - 成员行自然高 ≈ `6 + 6` padding + max(checkbox 14px, chip ≈17.5px) = **≈29.5px**（`styles.css:197` + `201` + `483`）
   - 单个 1 成员分组 ≈ 28 + 29.5 + 2px 边框 = **≈59.5px**；3 成员分组 ≈ **≈118px**
   - 合计（已含 `gap: 8px × 11 = 88px`）≈ **1097px**
4. **纵向 flex 做等比收缩**：5 个以上分组时，`260 - 8×(N-1)` 就是留给所有分组的总高。12 个分组时总共只剩 **172px**，平均每个分组 **≈14.3px**；即便只有 7 个分组，每个也只有 **≈30.3px**（自然高 118px 的 26%）。收缩是**按基础尺寸比例分配**的，所以成员多的分组被压得更多，且**分组头本身也一起被压**（它是分组内的普通块，跟着父盒内容区一起被裁）。
5. **裁切由 `.create-pick-group { overflow: hidden }`（`styles.css:195`）执行**：收缩后的分组盒是「14–30px 高的窄条」，内容区（`border-box` 下再减 2px 边框）装不下 28px 的分组头 + 29.5px 的成员行，于是被 `overflow: hidden` 齐整地切掉。

### 2.2 三个现象逐一对应

**现象 1：每个分组被渲染成「像输入框一样的带边框圆角窄条」（高约 30px）**
- 命中规则：`styles.css:194`（`display: flex` + `flex-direction: column` + `max-height: 260px`）+ `styles.css:195`（`border: 1px solid var(--border); border-radius: 7px; background: var(--panel-2); overflow: hidden`）。
- 解释：分组本身被压到 ≈14–30px 高，只剩「1px 边框 + 7px 圆角 + `--panel-2` 底色」这层壳可见；颜色（`#2c2823`）与全局输入框底色（`styles.css:91` 的 `var(--panel-2)`）**完全相同**，边框色（`var(--border)`）与输入框边框色（同一条规则）也**完全相同**，圆角 7px vs 输入框 4px 在窄条形态下几乎看不出差别 → 视觉上就是同款输入框。**「像输入框」不是被 `input` 规则命中（`div` 不可能命中 `input` 选择器），而是分组退化成一条壳，恰好与输入框同色同边框。**
- 高度对得上：7 个分组时理论条高 `(260 - 48)/7 ≈ 30.3px`，正是报告的「高约 30px」。

**现象 2：成员行（`label.create-pick-item`）被裁切，上下行文字重叠/截断**
- 命中规则：`styles.css:195` 的 `overflow: hidden` + 父级收缩（`194`）。
- 解释：分组盒只有 ~14–30px，`overflow: hidden` 从**分组盒的 padding box 下沿**直接切断。分组头（28px）通常整块或大半块被切掉；成员行（29.5px）只剩一条 0–2px 的窄缝，于是 `checkbox` / `type-chip` / `.create-pick-name` 的文字只露出上半截（或下半截）。**「上下行文字互相重叠」是观感**：被切剩的两条窄缝紧邻（`gap: 8px` 也参与收缩后仍存在，但每条缝里露的是不同行的残片），加上 `.create-pick-item` 的 `align-items: center`（`197`）把文字垂直居中，残片落在条带中央，于是相邻两条的残字看起来像压在一起。逻辑上并没有真的叠字（没有 `position: absolute`、没有负 margin），是**两行各自被横向切断后视觉相邻**。
- 注意这不是 `line-height` 问题：`.create-pick-item`（197）没设 `line-height`，`.create-pick-group-head`（196）也没设，均继承 `body` 默认，行盒不会小于字号。

**现象 3：列表底部被截断（最后一行只露出半截）**
- 命中规则：`styles.css:194` 的 `max-height: 260px` + `overflow-y: auto` + `gap: 8px`。
- 解释有两层，叠加后造成「最后一行半截」：
  1. 正常情况下（如果子项不收缩）260px 的滚动视口会**恰好切在某个分组的中间**——因为 12 个分组各约 59.5–118px，260px 不可能落在分组边界上。这是任何 `max-height` + `overflow-y: auto` 列表都有的「切在行中间」效应；`styles.css:535-538` 的注释说明作者在扫描弹窗里已经意识到这个问题（「双层滚动会让表格恰好截断在某一行，读起来像内容缺失」）。
  2. 现在**每个分组本身也被压成窄条**，12 个条 + 11 个 8px 间距 `= 172 + 88 = 260px` **刚好等于** `max-height`。也就是说全部内容「塞进去了、不产生滚动条」，但每个条都被切掉 70–90% 的内容——底部那个「半截」既是第 12 个被压扁的分组，也是它自己内部被 `overflow: hidden` 切掉一半的成员行。**没有滚动条可拖**，所以用户无法通过滚动看到被裁掉的内容，观感就是「列表被截断了」。

### 2.3 为什么不是别的原因（排除项）

- **不是选择器写太宽误伤**：见 §1.3，不存在 `.modal-card label` / `.modal-card > div` / `.create-pick-group div` 这类规则；`.create-pick-group` 的 `div` 身份也不会被 `input, select, textarea`（`styles.css:90`）命中。
- **不是 CSS 与 JSX 层级错位**：§1.5，逐层匹配。
- **不是样式表缺失/构建丢失**：`styles.css` 是唯一源，`main.jsx:4` 只 import 它，dist 产物含等价规则。
- **不是 `line-height` / `font-size` 撑破**：成员行/分组头都没设异常的 `line-height`；即便继承默认 1.2，29.5px 的行高也来自 padding + chip 高度，不是行距。
- **不是缺少高度**：`.modal-card`（`styles.css:809-813`）没有 `height`/`max-height`，卡片本身可以自然撑高——问题**只在** `.create-pick-list` 这层 260px 封顶 + 子项可收缩。

---

## 3. 最小修复方案（只改 CSS；以下为建议文本，**未实际修改源码**）

### 3.1 推荐改法：给列表项加「不许收缩」（3 处，改动 2 行）

`ui/src/styles.css:194`：
```diff
-.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }
+.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }
+.create-pick-list > .create-pick-group { flex: 0 0 auto; }
```

`ui/src/styles.css:196` / `197`（可选，但对「分组头永不被压」最直接；注意这条只在 `.create-pick-group` 自身变成 flex 容器时才有意义，当前它是普通块）：
```diff
-.create-pick-group-head { font-size: 11.5px; font-weight: 600; padding: 6px 10px; border-bottom: 1px solid var(--border); color: var(--muted); }
+.create-pick-group-head { font-size: 11.5px; font-weight: 600; padding: 6px 10px; border-bottom: 1px solid var(--border); color: var(--muted); flex-shrink: 0; }
```

**其实只要第一条 `flex: 0 0 auto` 就够了**——`flex-shrink: 0` 让每个分组保持自然高度（59.5–118px），内容总高 1097px 超过 260px，`overflow-y: auto` 于是正常出现纵向滚动条，切点落在某个分组的中间（正常的「滚动列表截断」观感），三个现象同时消失。后两条是加固，防止以后有人把 `.create-pick-group` 改成 flex 容器时复发。

### 3.2 备选改法（如果不希望出现内层滚动条）

把固定高度换成「让弹窗自己滚」，即把 `max-height` 从列表上拿掉，交给卡片：

```diff
-.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }
+.create-pick-list { display: flex; flex-direction: column; gap: 8px; padding-right: 4px; margin-top: 2px; }
+.create-model-card { max-height: calc(90vh - 10vh); overflow-y: auto; }   /* 与 .modal-backdrop 的 padding: 10vh 16px 16px 配合 */
```

代价：整个弹窗（含「模型 ID」输入框和底部按钮）一起滚，按钮会滚出视野；且 12 个分组会让弹窗很高。**不推荐**，列出只为说明取舍。

### 3.3 附带建议（可选，不属于本次故障）

`styles.css:513-515` 与 `592-594` 的注释已经记录了「`.modal-card` 的 520px 在后面，单类会被盖掉」的坑，`.create-model-card`（`186`）靠「同优先级 + 后出现」赢过 `809`。这与本次无关，但建议后续统一改成 `.modal-card.create-model-card` 双类写法，避免排序依赖。

### 3.4 修复后每个元素的预期盒模型

| 元素 | 修复后高度 | 滚动 | 裁切 |
| --- | --- | --- | --- |
| `div.modal-backdrop` | 视口高（`position: fixed; inset: 0`） | `overflow-y: auto`（视口不够时整页滚） | 无 |
| `form.modal-card.create-model-card` | 由内容撑开；`padding: 16px`；宽 560px（`186` 覆盖 `811` 的 520px） | 无（不设高度） | 无 |
| `div.create-pick-list` | **固定 260px**（`max-height` 生效，内容 1097px > 260px） | **`overflow-y: auto` → 出现纵向滚动条** | 视口边界切在分组中间（正常滚动列表行为） |
| `div.create-pick-group` | **自然高 59.5px（1 成员）/ 89px（2 成员）/ 118px（3 成员）**，`flex: 0 0 auto` 后不再被压 | 无 | `overflow: hidden` 仍保留，但内容不再溢出 → 不裁切任何东西 |
| `div.create-pick-group-head` | 28px（6+6 padding + ≈16px 行盒），底部 1px 分隔线完整可见 | 无 | 无 |
| `label.create-pick-item` | 29.5px（6+6 padding + max(14px checkbox, 17.5px chip)），`display: flex; align-items: center` 垂直居中 | 无 | 无（`.create-pick-name` 仍按 `text-overflow: ellipsis` 横向省略，属预期） |
| `span.type-chip` | ≈17px 行内块 | 无 | 无 |
| `span.badge.muted` | ≈17px 行内块 | 无 | 无 |
| `div.row.create-model-actions` | 内容高，`flex-wrap: wrap` 保证窄屏不挤 | 无 | 无 |

### 3.5 验证方式（本任务未执行，留给实施者）

本任务是只读排查，所以我**没有**改源码，也没有跑构建。实施上述 diff 后建议用：

```
cd /Users/xiaoxu/Documents/WorkSpace/llm-local/ui && npm run build
```
期望 `exit 0`；随后在 Models / Routing 页打开弹窗，用 DevTools 抽查：
- `.create-pick-group` 的 `getBoundingClientRect().height` 应 ≥ 59（1 成员组），不再是 ~30；
- `.create-pick-list` 的 `scrollHeight` ≈ 1097、`clientHeight` = 260、`scrollTop` 可滚动（`scrollHeight > clientHeight`）；
- `.create-pick-group-head` 的 `getBoundingClientRect().height` ≈ 28。

---

## 4. 置信度与不确定点

**置信度：高。** 理由：根因是单一机制（纵向 flex + 子项默认可收缩 + 父级 `overflow: hidden`），三个现象各自有对应的、可复算的数字（1097px 内容 / 260px 上限 / 30.3px 条高 / 28px 头高 / 29.5px 行高），且已排除所有「宽选择器误伤」和「结构错位」的可能（§1.3、§1.5）。

**不确定点（按影响排序）：**

1. **现象 3 的「半截」有两种观感，静态分析无法区分是哪一种。** 若滚动条渲染为占位（macOS 默认 overlay，不占宽；Windows/Linux 传统滚动条会占约 15px），列表宽度会有细微差异，但不影响「最后一行被切」的结论。真正需要线上实测确认的是：**用户看到「半截」时滚动条是否可拖**——如果可拖，说明收缩没有我想的那么极端（可能是浏览器对 `flex-shrink` 的分配与我的等比模型有差），如果不可拖，则完全吻合「12 条刚好塞满 260px」。这一点由子代理 B 的线上实测覆盖。
2. **条高的精确值依赖浏览器字体度量。** 我按 11.5px 字 → ≈16px 行盒、11px 字 + 2px padding → ≈17.5px chip 估算，真机可能 ±2px。`flex: 0 0 auto` 的修复不依赖这个精度，所以不影响结论；但「为什么正好看起来像 30px 输入框」这个数字是估算，不是实测。
3. **`overflow: hidden` 与 flex 收缩的交互细节**：收缩后分组的 `min-height: auto`（自动最小尺寸）理论上允许内容把子项撑高，但**仅当 `overflow` 为 `visible`**；`styles.css:195` 的 `overflow: hidden` 让自动最小尺寸退化为 0，所以收缩能一路压到 ≈14px。这是本结论的关键前提——它是 CSS Flexbox 规范中「滚动容器/非 visible overflow 的 flex item 自动最小尺寸为 0」的行为，我未能在本次离线环境抓到规范原文（W3C/MDN 抓取被截断），故按规范常识陈述；若需要法证级引用，请由能访问网络的环节补一条链接。**实务上不影响判断**：现象本身（分组被压成窄条）就是该行为的直接观测结果。
4. **`.providers-page` 的排除依赖当前 JSX。** 若将来有人把 `CreateModelDialog` 挪到 `ProvidersPage` 内部渲染，`styles.css:308-312` 会开始命中——但那条只改背景/边框/文字颜色，不会重新引入「窄条」问题。
5. **未覆盖**：`ui/dist/` 下的产物是否需要随源码一起重建（`npm run build`），以及网关静态托管的是 `ui/dist` 还是 `ui/src`，属于部署问题，超出本次只读范围。B/C 子代理如有结论可合并。

---

## 5. 附：本次只读排查的执行记录（可复现）

- 读文件：`ui/src/components/routes/CreateModelDialog.jsx`（全 88 行）、`ui/src/providerGroups.js`（全 243 行）、`ui/src/styles.css`（全 1028 行）。
- 解析：用脚本把 `styles.css` 剥注释后按 `([^{}]+)\{([^{}]*)\}` 提取出 **632 条规则**，按选择器过滤出所有可能命中弹窗元素及其祖先/后代的规则（结果即 §1.3 表），并断言：注释开闭各 76、花括号 642/642 平衡（无语法断裂）、`.create-pick-group {` 与 `.create-pick-list {` 各出现一次、`.create-pick-list` 块内无 `min-height`、全表无 `.modal-card > *` / `.modal-card div` / `.modal-card label` / 裸 `label {`。
- 交叉核对：`ui/dist/assets/index-Cdz3IfeD.css` 中对应规则与源码逐字节等价（排除构建丢样式）；`grep -rln "create-pick"` 排除 node_modules 后只命中 `styles.css` 与 `CreateModelDialog.jsx`（无第二份样式源）；`ui/src` 内无 `<style>` / `insertRule` / `adoptedStyleSheets`。
- 数据侧（只统计数据，不输出任何凭据）：`config/providers.json` 共 22 条 / 12 个站点，每组 1–3 条 → 用于计算 1097px 内容高与 30.3px 条高。
- 未做：未修改任何源码文件（本报告是唯一新增文件）；未运行 `git` 写操作；未访问运行实例；未读子代理 B/C 的报告。

---

# 新增模型路由弹窗布局错乱 —— 线上实测报告（B）

- 实测人：子代理 B（线上实测）
- 实测时间：2026-11-27 11:53–11:57（本机时间）
- 实测对象：`http://127.0.0.1:17888/`（工作区部署实例）
- 浏览器：Playwright 1.63.0 + bundled `chromium_headless_shell-1243`（headless），视口 1920×1000，DPR 1
- 全程只读：只做导航 / 点「＋ 新增模型」开弹窗 / 测量 / 截图。**未点「创建路由」，未提交任何表单，未勾选后保存。HTTP 只发 GET。** 未重启网关，未写部署目录，未改仓库任何文件（`docs/tasks/` 是唯一新增目录，属于本任务产出物）。

---

## 1. 80 端口 / 17888 / 部署目录 三者关系

### 1.1 结论

**80 端口现在没有监听、没有服务、没有反代。** `http://127.0.0.1/` 连接被拒（`curl` exit 7 / Chromium `ERR_CONNECTION_REFUSED`）。因此**无法用 `http://127.0.0.1/` 复现用户截图里的地址栏**；用户在截图那一刻看到的 80 端口页面，在本次实测时已不存在。布局问题本身在 17888 上 100% 复现（见第 3 节），所以「80 端口到底是什么」对根因判断不构成阻塞。

**线上 = 17888 = 部署目录 `~/.local/share/llm-local-gateway`，三者是同一份构建，字节一致。** 工作区 `ui/src/styles.css` 与这份构建在 `.create-model*` / `.create-pick*` / `.modal-card` 规则上**完全一致**（仅压缩格式差异，见第 2 节）。所以**改工作区 → 同步部署，就能修好线上**。

### 1.2 证据

80 端口探测（三条全失败）：

```
$ curl -sv --max-time 10 http://127.0.0.1/ -o root80.html
*   Trying 127.0.0.1:80...
* connect to 127.0.0.1 port 80 from 127.0.0.1 port 64170 failed: Connection refused
* Failed to connect to 127.0.0.1 port 80 after 0 ms: Couldn't connect to server
$ echo $?    # 7

$ for u in "http://[::1]/" "http://127.0.0.1/" "http://localhost/"; do curl -s -o /dev/null -w '%{http_code}' --max-time 4 "$u"; done
000 / 000 / 000     # 全 exit 7
```

浏览器侧同样被拒：

```
SCRIPT ERROR: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1/
  at main (/private/tmp/lm-audit.P5skdp/layout-audit.mjs:85:16)
```

监听表里只有 17888，没有任何 80：

```
$ lsof -nP -iTCP -sTCP:LISTEN | grep -E ':(80|8080|17888|3000|5173)\b'
node       1509 xiaoxu   14u  IPv4 0x...  0t0  TCP *:17888 (LISTEN)

$ netstat -anv -p tcp | awk '$4 ~ /\.80$/ && $6=="LISTEN"'
（空）
```

反代排查（均未命中）：

| 检查项 | 结果 |
|---|---|
| `ps aux \| grep -iE 'caddy\|nginx\|frp\|traefik\|pf'` | 空 |
| `launchctl list \| grep -iE 'caddy\|nginx\|proxy\|gateway\|llm'` | 只有 `com.xiaoxu.llm-local.gateway`(pid 1509)、`com.xiaoxu.llm-local.update`、`com.xiaoxu.agent2api.gateway`、苹果自带 `networkserviceproxy`，**无 caddy/nginx/frp/traefik** |
| `ls ~/Library/LaunchAgents` | 9 个 plist，无任何反代程序 |
| `scutil --proxy` | `HTTPEnable:0 HTTPSEnable:0 PAC:0 SOCKS:0` —— 系统级代理全关 |
| `/etc/hosts` | 只有 `127.0.0.1 localhost`，无自定义映射 |
| `sudo -n pfctl -s nat` | `sudo: a password is required` —— **未能读取 pf 端口转发规则（需 root）。这是唯一未排除的反代可能：pf rdr 到 80。但 pf 转发也要有后端监听，而当前 80 无任何响应，故即使曾有 pf 规则现在也不生效。** |

`~/Library/LaunchAgents/com.xiaoxu.llm-local.gateway.plist` 证实实例只监听配置端口（`WorkingDirectory` = `~/.local/share/llm-local-gateway`，`ProgramArguments` = `node server/src/index.js`）。部署配置 `~/.local/share/llm-local-gateway/config/providers.json` 里 `gateway.host="0.0.0.0"`、`gateway.port=17888`，**配置里没有 80**。网关自身日志也只出现 17888：

```
$ tail ~/Library/Logs/llm-local/gateway.stdout.log
[local-llm-gateway] listening on http://0.0.0.0:17888
  Admin panel:      http://0.0.0.0:17888/
```

> **80 端口定性：未确认（服务已不在）。** 已排除：caddy/nginx/frp/traefik 进程、LaunchAgent 反代、系统代理、hosts 映射、网关自身监听 80。未排除：root 域内的 pf rdr 规则（无 root 权限读取）。**建议**：当用户再次需要 80 端口时，以 `sudo pfctl -sn` + `sudo lsof -nP -iTCP:80 -sTCP:LISTEN` 确认；这不影响本次修复。

### 1.3 构建一致性（hash 证据）

| 资源 | 17888 线上取回 | 部署目录 `~/.local/share/llm-local-gateway/ui/dist/` | 工作区 `ui/dist/` |
|---|---|---|---|
| `index.html` | 405 B，引用 `/assets/index-iKfsZ1HK.js` + `/assets/index-Cdz3IfeD.css` | 405 B，`diff` 与线上**完全相同** | 405 B，引用同样两个 hash |
| `index-Cdz3IfeD.css` | sha256 `e4fb65bf3782b4…3749f1c7`（47836 B） | sha256 **同左** | sha256 **同左** |
| `index-iKfsZ1HK.js` | sha256 `530cdb23479d41…ea75881`（370407 B） | sha256 **同左** | sha256 **同左** |

```
$ diff <(curl -s http://127.0.0.1:17888/) ~/.local/share/llm-local-gateway/ui/dist/index.html && echo IDENTICAL
IDENTICAL

$ shasum -a 256 live.css deployed.css wsdist.css
e4fb65bf3782b4957ed46db52a7c9cb11723a4bc9b40cd8a05cb47dc3749f1c7  live.css
e4fb65bf3782b4957ed46db52a7c9cb11723a4bc9b40cd8a05cb47dc3749f1c7  deployed.css
e4fb65bf3782b4957ed46db52a7c9cb11723a4bc9b40cd8a05cb47dc3749f1c7  wsdist.css
```

线上 JS 里确实含弹窗代码，确认测的是同一个组件：`grep -c '挂载站点' live.js` → `1`，`grep -c 'create-pick-list' live.js` → `1`。

> 注意时间差：部署 `index.html` 的 `Last-Modified: Fri, 20 Nov 2026 08:20:19 GMT`（部署目录 mtime Nov 20 16:20），工作区 `ui/dist/` mtime Nov 20 10:56 —— 但两者**内容 hash 完全相同**，说明工作区 `ui/dist` 不是过期产物，只是拷贝时间不同。工作区源码 `ui/src/styles.css` mtime Oct 29 11:35、`CreateModelDialog.jsx` Sep 24 16:41，均早于构建，且 `styles.css` 在 git 里**未被修改**（`git status --porcelain -- ui/src/styles.css` 为空）。

---

## 2. 部署 CSS 与工作区 CSS 相关规则对照

### 2.1 结论

**相关规则逐条一致，只有压缩格式差异（空格、`0.45`→`.45`、`rgba(255,255,255,0.03)`→`#ffffff08`、`[type="checkbox"]`→`[type=checkbox]`），无语义差异。** 所以线上跑的规则就是工作区源码里的规则；改 `ui/src/styles.css` 再重新构建同步，即可修好线上。

### 2.2 原文对照（部署侧为 `grep -o` 截出的压缩片段，工作区为 `ui/src/styles.css` 原文行号）

| 选择器 | 部署 CSS（压缩原文） | 工作区 `ui/src/styles.css` |
|---|---|---|
| `.create-model-card` | `.create-model-card{width:560px}` | L186 `.create-model-card { width: 560px; }` |
| `.create-model-head` | `.create-model-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}` | L187 同义 |
| `.create-model-hint` | `.create-model-hint{color:var(--muted);font-size:12.5px;line-height:1.6;margin:0 0 14px}` | L189 同义 |
| `.create-model-label` | `.create-model-label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin:12px 0 5px}` | L190 同义 |
| `.create-model-error` | `.create-model-error{color:var(--err);font-size:12px;margin-top:4px}` | L193 同义 |
| **`.create-pick-list`** | `.create-pick-list{display:flex;flex-direction:column;gap:8px;max-height:260px;overflow-y:auto;padding-right:4px;margin-top:2px}` | L194 `.create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding-right: 4px; margin-top: 2px; }` |
| **`.create-pick-group`** | `.create-pick-group{background:var(--panel-2);border:1px solid var(--border);border-radius:7px;overflow:hidden}` | L195 `.create-pick-group { background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }` |
| `.create-pick-group-head` | `.create-pick-group-head{font-size:11.5px;font-weight:600;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--muted)}` | L196 同义 |
| `.create-pick-item` | `.create-pick-item{display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer;font-size:12.5px}` | L197 同义 |
| `.create-pick-item:hover` | `{background:#ffffff08}` | L198 `rgba(255,255,255,0.03)`（= `#080808` 同值） |
| `.create-pick-item.on` | `{background:#a08cc91a}` | L199 `rgba(160,140,201,0.1)`（同值） |
| `.create-pick-item.disabled` | `{opacity:.45;cursor:not-allowed}` | L200 `opacity:0.45` |
| `.create-pick-item input[type=checkbox]` | `{accent-color:var(--accent);width:14px;height:14px;flex-shrink:0}` | L201 `[type="checkbox"]` 同义 |
| `.create-pick-name` | `{font-family:var(--mono, ui-monospace, monospace);font-size:11.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` | L202 同义 |
| `.create-model-actions` | `{justify-content:flex-end;margin-top:16px;gap:8px}` | L203 同义 |
| `.modal-card` | `.modal-card{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:16px;width:520px;max-width:100%;box-shadow:0 8px 32px #0006}` | L809 同义 |

规则条数：在工作区 `styles.css` 中命中 `.create-model*`/`.create-pick*` 的规则 19 条 + `.modal-card` 1 条 = 20 条；部署 CSS 中同样 20 条，选择器集合（归一化 `[type="checkbox"]` 写法后）**完全相等**。

全表归一化 diff 也只剩 minifier 产物差异（`rgba()`→hex、`::before`→`:before`、`0.45`→`.45`、`0x`→`0`、选择器合并等），无一条是「源码有新规则但构建里没有」或反过来。工作区规则总数 632、部署 629，差的 3 条经核对是选择器合并（如 `.connect-url`/`.connect-key` 合成一条、`.route-health-cooling`/`.route-health-degraded` 合成一条）与 keyframes `from`/`0%` 的写法差异，非新增/删除。

> 顺带排除一个次要差异：工作区 `styles.css` 用 `min-width: min(100%, 220px)` 这类带空格写法，部署里是 `min(100%,220px)`，CSS 语义相同。

---

## 3. 浏览器实测数据

### 3.1 实测结论（根因，一句话）

**`.create-pick-list` 是 `display:flex; flex-direction:column; max-height:260px`，11 个 `.create-pick-group` 作为 flex 子项默认 `flex-shrink:1`，被压扁到 11–22px 高（只够放下分组头）；分组又有 `overflow:hidden`，于是 `label.create-pick-item` 全部被裁掉在分组边框之外，形成「一条条像输入框的窄条」+ 文字重叠 + 底部截断；又因为子项被压扁后内容的溢出算作 ink overflow，列表 `scrollHeight`(260) 等于 `clientHeight`(260)，`overflow-y:auto` 判定为「无需滚动」，所以列表根本滚不动，最后一行永远看不到。**

关键机制记清楚：**列表 max-height 260px 内塞了 11 个被压扁的分组，压缩后总高正好等于 260，容器认为「没有溢出」，因此 `overflow-y:auto` 不产生滚动条。** 这是「底部截断且无法滚动」的直接原因。

### 3.2 实测输出（`node layout-audit.mjs http://127.0.0.1:17888/ --shots …`，退出码 **1**）

元素测量表（节选，完整表见脚本运行输出；x/y/w/h 为 `getBoundingClientRect`）：

| 元素 | idx | x | y | w | h | scrollH | clientH | Δh | display | overflowY | maxH | padding | radius |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `.create-model-card` | 0 | 700 | 100 | **520** | 511 | 509 | 509 | 0 | block | visible | none | 16px | 8px |
| `.create-pick-list` | 0 | 717 | 286 | 486 | **260** | **260** | **260** | **0** | flex | **auto** | **260px** | `0 4px 0 0` | 0 |
| `.create-pick-group` | 0 | 717 | 286 | 482 | **21.9** | **126** | **20** | **+106** | block | **hidden** | none | 0 | 7px |
| `.create-pick-group` | 1 | 717 | 315.9 | 482 | **21.3** | 122 | 19 | +103 | block | hidden | none | 0 | 7px |
| `.create-pick-group` | 2 | 717 | 345.2 | 482 | **11.3** | 59 | 9 | +50 | block | hidden | none | 0 | 7px |
| `.create-pick-group` | 4 | 717 | 383.7 | 482 | **21.3** | 122 | 19 | +103 | block | hidden | none | 0 | 7px |
| `.create-pick-group` | 9 | 717 | 500 | 482 | **21.8** | 125 | 20 | +105 | block | hidden | none | 0 | 7px |
| `.create-pick-group-head` | 0 | 718 | 287 | 480 | 29 | 28 | 28 | 0 | block | visible | none | `6px 10px` | 0 |
| `.create-pick-item` | 0 | 718 | **316** | 480 | 32 | 32 | 32 | 0 | **flex** | visible | none | `6px 10px` | 0 |
| `.create-pick-item` | 21 | 718 | **588.8** | 480 | 32 | 32 | 32 | 0 | flex | visible | none | `6px 10px` | 0 |
| `.create-pick-item input` | 0 | 732 | 325 | 14 | 14 | 14 | 14 | 0 | block | visible | none | 0 | 0 |
| `.create-pick-name` | 0 | 842.3 | 325 | 20.7 | 14 | 14 | 14 | 0 | block | hidden | none | 0 | 0 |
| `.type-chip` | 0 | 757 | 324.5 | 77.3 | 15 | 15 | 15 | 0 | block | visible | none | `1px 7px` | 9px |
| `.badge.muted` | 0 | 984.2 | 386 | 52 | 21 | 21 | 21 | 0 | block | visible | none | `2px 8px` | 10px |

**读数要点**：
1. `.create-pick-group` 高度 **11.2–21.9px**，而它内部 `scrollHeight` 是 **58–126px** → 每个分组被压掉了 **49–106px** 的内容，`overflow:hidden` 让这部分直接消失。这就是现象 1（窄条）和现象 2（成员被裁切）的量化来源。
2. `.create-pick-group-head` 高 26–29px，**比它所在的分组（11–22px）还高** → 分组头本身都溢出了分组框。视觉上「一个 30px 左右的圆角窄条」就是分组框边界，里面的分组头文字贴着边。
3. 11 个分组 y 坐标从 286 排到 529.8，间距 19–29px，而每个 `.create-pick-item` 高 32–33px → 相邻分组的成员行在视觉上必然交错重叠（例如 group 0 的 3 个 item 占 y=316/348/380，group 1 的分组头在 y=316.9，group 1 的 item 在 y=342.9…）。这就是现象 2「上下行文字互相重叠/截断」。
4. 最后一个 `.create-pick-item` 底边 **y=620.8**，`.create-pick-list` 可视区底边 **y=546**，弹窗 `.create-model-card` 底边 **y=611** → 最后一行**超出列表 74px、超出弹窗 10px**。这就是现象 3。

### 3.3 分组 → 成员越界明细（22 处，全部越界）

| 分组 | 分组矩形 (top→bottom, h) | 成员数 | 成员矩形 y 范围 | 越界 |
|---|---|---|---|---|
| 小水管 | 286 → 307.9, 21.9 | 3 | 316–348 / 348–380 / 380–413 | 3/3 越出 |
| xqapi.com | 315.9 → 337.2, 21.3 | 3 | 342.9–374.9 / 374.9–406.9 / 406.9–438.9 | 3/3 |
| go | 345.2 → 356.5, 11.3 | 1 | 372.2–405.2 | 1/1 |
| nVidia | 364.5 → 375.7, 11.2 | 1 | 391.5–423.5 | 1/1 |
| 1pkapi.com | 383.7 → 405, 21.3 | 3 | 410.7–442.7 / 442.7–474.7 / 474.7–506.7 | 3/3 |
| Codex OAuth (CLIProxyAPI) | 413 → 424.1, 11.2 | 1 | 440–472 | 1/1 |
| atria | 432.1 → 443.4, 11.3 | 1 | 459.1–492.1 | 1/1 |
| api.atria-asi.ai | 451.4 → 467.8, 16.4 | 2 | 478.4–510.4 / 510.4–543.4 | 2/2 |
| atria(书生) | 475.8 → 492, 16.2 | 2 | 502.8–534.8 / 534.8–566.8 | 2/2 |
| api.commandcode.ai | 500 → 521.8, 21.8 | 3 | 527–560 / 560–593 / 593–626 | 3/3 |
| 127.0.0.1:3065 | 529.8 → 546, 16.2 | 2 | 556.8–588.8 / 588.8–620.8 | 2/2 |

**成员互相重叠：0 处。** 成员是按 flex 正常排的（`.create-pick-item` 自己 `display:flex`、高度 32px 正常），重叠只发生在**分组框边界与成员**之间 —— 即「成员越出分组，分组框却按 11–22px 画了一条边框」。这解释了用户看到的「像输入框的窄条 + 文字互压」。

### 3.4 文本溢出 / 裁切元素（11 个，全部是 `.create-pick-group`）

```
[裁切] <div class="create-pick-group"> scrollH=126 clientH=20 overflow=hidden/hidden/hidden  "小水管…"
[裁切] <div class="create-pick-group"> scrollH=122 clientH=19  overflow=hidden/hidden/hidden  "xqapi.com…"
[裁切] <div class="create-pick-group"> scrollH=59  clientH=9   overflow=hidden/hidden/hidden  "go…"
[裁切] <div class="create-pick-group"> scrollH=58  clientH=9   overflow=hidden/hidden/hidden  "nVidia…"
[裁切] <div class="create-pick-group"> scrollH=122 clientH=19  overflow=hidden/hidden/hidden  "1pkapi.com…"
[裁切] <div class="create-pick-group"> scrollH=58  clientH=9   overflow=hidden/hidden/hidden  "Codex OAuth (CLIProxyAPI)…"
[裁切] <div class="create-pick-group"> scrollH=59  clientH=9   overflow=hidden/hidden/hidden  "atria…"
[裁切] <div class="create-pick-group"> scrollH=91  clientH=14  overflow=hidden/hidden/hidden  "api.atria-asi.ai…"
[裁切] <div class="create-pick-group"> scrollH=90  clientH=14  overflow=hidden/hidden/hidden  "atria(书生)…"
[裁切] <div class="create-pick-group"> scrollH=125 clientH=20  overflow=hidden/hidden/hidden  "api.commandcode.ai…"
[裁切] <div class="create-pick-group"> scrollH=90  clientH=14  overflow=hidden/hidden/hidden  "127.0.0.1:3065…"
```

注意 `.create-pick-list` 自己 **不在这张表里**（scrollH=clientH=260，无溢出），也就是说**真正的内容高度全部被 hidden 的分组吃掉了，列表层完全看不到**。这正是「列表无法滚动」的机制证明。

### 3.5 列表能否滚动到底

```json
{
  "ok": false, "canScroll": false, "before": 0, "maxScroll": 0, "scrolledBy": 0,
  "listRect":   { "top": 286, "bottom": 546, "h": 260 },
  "cardRect":   { "top": 100, "bottom": 611, "h": 511 },
  "lastItemRect": { "top": 589, "bottom": 621, "h": 32 },
  "listScrollH": 260, "listClientH": 260,
  "fullyInList": false, "fullyInCard": false, "fullyInViewport": true,
  "lastItemInfo": "anthropic-messagesagent2api-anthropic"
}
```

**`canScroll:false`、`maxScroll:0` —— 赋值 `scrollTop = scrollHeight` 后滚动量仍然为 0，列表滚不动。** 最后一项 y=589→621，列表可视区到 546、弹窗到 611，两处都不完整。这就是现象 3。

### 3.6 命中元素的 CSS 规则清单（节选，带标注）

| 是否限高/裁切/加边框 | selector | 规则来源 | cssText |
|---|---|---|---|
| — | `*` | index-Cdz3IfeD.css | `box-sizing: border-box` |
| — | `.badge` | 同上 | `display:inline-block; padding:2px 8px; border-radius:10px; font-size:12px` |
| — | `.badge.muted` | 同上 | `background:rgba(139,147,163,.15); color:var(--muted)` |
| **边框圆角** | `input, select, textarea` | 同上 | `background:var(--panel-2); border:1px solid var(--border); color:var(--text); padding:6px 8px; border-radius:4px; font-size:13px` |
| — | `.create-model-card` | 同上 | `width:560px` |
| **限高 + 裁切/滚动 + flex-column** ← **根因所在** | `.create-pick-list` | 同上 | `display:flex; flex-direction:column; gap:8px; max-height:260px; overflow-y:auto; padding-right:4px; margin-top:2px` |
| **裁切/滚动 + 边框圆角** ← **根因放大器** | `.create-pick-group` | 同上 | `background:var(--panel-2); border:1px solid var(--border); border-radius:7px; overflow:hidden` |
| — | `.create-pick-group-head` | 同上 | `font-size:11.5px; font-weight:600; padding:6px 10px; border-bottom:1px solid var(--border); color:var(--muted)` |
| — | `.create-pick-item` | 同上 | `display:flex; align-items:center; gap:8px; padding:6px 10px; cursor:pointer; font-size:12.5px` |
| — | `.create-pick-item.disabled` | 同上 | `opacity:.45; cursor:not-allowed` |
| — | `.create-pick-item input[type=checkbox]` | 同上 | `accent-color:var(--accent); width:14px; height:14px; flex-shrink:0` |
| 裁切/滚动 | `.create-pick-name` | 同上 | `font-family:var(--mono…); font-size:11.5px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap` |
| — | `.type-chip` | 同上 | `display:inline-block; padding:1px 7px; border-radius:9px; font-size:11px; white-space:nowrap` |
| **边框圆角** | `.modal-card` | 同上 | `background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:16px; width:520px; max-width:100%; box-shadow:0 8px 32px #0006` |

**没有其他样式表或规则在覆盖**：全部命中规则只有这一份 `index-Cdz3IfeD.css`（`document.styleSheets` 遍历 1 个同源表，无跨域表）。特别确认：
- **没有** `.create-pick-group { height }` 或 `max-height` 规则 —— 压扁完全来自 flex 默认 `flex-shrink:1`，不是某条显式规则。
- **没有** `.create-pick-item { height }` 规则 —— 成员自身高度正常（32px）。
- 通用 `input,select,textarea{border-radius:4px;padding:6px 8px}` 只作用于勾选框（实测 `.create-pick-item input` padding=0、radius=0，说明 `.create-pick-item input[type=checkbox]` 的显式规则已覆盖宽度，padding/radius 未受影响；这不构成窄条外观 —— 窄条是分组框本身）。
- 实测 `.create-model-card` 宽度 = **520px**（`.modal-card` 后出现，覆盖了 `.create-model-card` 的 `560px`）。这**不是**本次三个现象的原因，但顺带记录：`styles.css:186` 的 `.create-model-card{width:560px}` 被 `styles.css:809` 的 `.modal-card{width:520px}` 覆盖（同特异性，后者在后）。若希望弹窗宽 560，需要提高特异性或调顺序。

### 3.7 根因的反事实验证（决定性证据）

在浏览器里只注入**一条** CSS（不改文件、不改构建），重测：

```
### baseline (无注入)
   group 高度: [21.9,21.3,11.3,11.2,21.3,11.2,11.3,16.4,16.2,21.8,16.2]
   list: h=260 scrollH=260 clientH=260 canScroll=false maxScroll=0  cardH=511
   成员越出分组=22  成员重叠=0  分组裁切内容=11
   最后一项完整在列表内=false 完整在弹窗内=false

### H1: .create-pick-list > .create-pick-group { flex-shrink: 0 }
   group 高度: [128,124,61,60,124,60,61,93,92,127,92]
   list: h=260 scrollH=1102 clientH=260 canScroll=true maxScroll=842  cardH=511
   成员越出分组=0  成员重叠=0  分组裁切内容=0
   最后一项完整在列表内=true 完整在弹窗内=true

### H2: .create-pick-list { display: block }
   group 高度: [128,124,61,60,124,60,61,93,92,127,92]
   list: h=260 scrollH=1102 clientH=260 canScroll=true maxScroll=842  cardH=511
   成员越出分组=0  成员重叠=0  分组裁切内容=0
   最后一项完整在列表内=true 完整在弹窗内=true

### H3: .create-pick-list > .create-pick-group { min-height: max-content }
   group 高度: [128,124,61,60,124,60,61,93,92,127,92]
   list: h=260 scrollH=1102 clientH=260 canScroll=true maxScroll=842  cardH=511
   成员越出分组=0  成员重叠=0  分组裁切内容=0
   最后一项完整在列表内=true 完整在弹窗内=true
```

**三选一均可修复**（H1 最小改动，只加一条声明；H2 改回块级布局，需要补 gap 替代；H3 等效 H1）。修复后分组高度恢复 60–128px、列表 scrollHeight 1102 > clientHeight 260（真正可滚动 842px）、0 处越界、0 处裁切、最后一项完整可见。反事实截图见 `shots/dialog-fixed-top.png`、`shots/dialog-fixed-bottom.png`。

### 3.8 建议修复（供 A/C 与修复方参考，本代理未改任何文件）

最小改动（4 字 + 1 行）—— 在 `ui/src/styles.css` L195 的 `.create-pick-group` 规则里加 `flex-shrink: 0;`：

```css
.create-pick-group {
  flex-shrink: 0;                     /* 新增: 不让 column flex 容器压扁分组 */
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 7px;
  overflow: hidden;
}
```

或者更明确地限定子项（不动 `.create-pick-group` 的通用语义）：在 L194 后加一条

```css
.create-pick-list > .create-pick-group { flex-shrink: 0; }
```

**风险提示**：`flex-shrink:0` 的副作用是分组永不收缩，配合 `.create-pick-list` 的 `max-height:260px` + `overflow-y:auto` 才能滚起来 —— 这两个属性本来就存在，所以安全。若将来有人去掉 `max-height`，列表会无限变高（当前 `max-height` 是必要的），建议在注释里写明两者是配套的。

> 附带发现（不在本次三个现象内，但同属该弹窗）：`.create-model-card` 的 `width:560px` 被 `.modal-card` 的 `width:520px` 覆盖，弹窗实测宽 520px。若设计意图是 560px，需要单独处理；不要与本 bug 一起改，避免混淆验收。

---

## 4. 截图

目录：`docs/tasks/create-model-dialog-layout/shots/`（仓库内，绝对路径 `/Users/xiaoxu/Documents/WorkSpace/llm-local/docs/tasks/create-model-dialog-layout/shots/`）

| 文件 | 内容 | 说明 |
|---|---|---|
| `dialog.png` | 弹窗区域截图（列表滚到顶） | **问题现场**：`.create-pick-group` 全部呈 30px 左右圆角窄条，站点名可见但成员行被裁掉，仅零星文字露出（与用户截图一致） |
| `dialog-scrolled-bottom.png` | 同上（尝试滚到底后） | **与 `dialog.png` 完全相同**（两文件同 size 38567 B）—— 证明列表滚不动 |
| `page-full.png` | 1920×1000 全页截图 | 弹窗在页面中的位置与背景 |
| `dialog-fixed-top.png` | 注入 H1 后的弹窗（顶部） | **反事实**：分组恢复完整高度，checkbox + type-chip + 名称 + 未启用徽章完整可见 |
| `dialog-fixed-bottom.png` | 注入 H1 后的弹窗（滚到底） | **反事实**：列表可滚，最后一项「anthropic-messages / agent2api-anthropic」完整可见 |

> 截图均由 Playwright `page.screenshot` / `locator.screenshot` 生成，无任何 key/token 出现在截图内容或文件名里。

---

## 5. 体检脚本

### 5.1 运行方式

```bash
# 默认打 17888，截图到指定目录
node /tmp/lm-audit.P5skdp/layout-audit.mjs http://127.0.0.1:17888/ --shots /tmp/lm-audit.P5skdp/shots-17888

# 只测不截图
node /tmp/lm-audit.P5skdp/layout-audit.mjs http://127.0.0.1:17888/

# 机器可读输出
AUDIT_JSON=/tmp/a.json node /tmp/lm-audit.P5skdp/layout-audit.mjs http://127.0.0.1:17888/
```

**临时目录留存副本**（可直接用于修复后的回归验收）：
- `/tmp/lm-audit.P5skdp/layout-audit.mjs` ← 主脚本（体检，带退出码）
- `/tmp/lm-audit.P5skdp/counterfactual.mjs` ← 反事实对照（baseline / H1 / H2 / H3）
- `/tmp/lm-audit.P5skdp/verify-fix-shot.mjs` ← 注入修复后截图

三个脚本都不在仓库内，仓库里也没有它们的副本（已确认 `git status` 未因脚本变化）。

**实测退出码**：
| 目标 | 退出码 | 含义 |
|---|---|---|
| `http://127.0.0.1:17888/`（修复前） | **1** | 布局错乱（断言 A1/A2/A3 全 FAIL） |
| `http://127.0.0.1/`（80 端口） | **2** | 脚本自身失败：`ERR_CONNECTION_REFUSED`（端口无服务） |

**验收方法（修复后）**：重跑第一条命令，**期望退出码 0**。

依赖解析说明：ESM 下 `NODE_PATH` 无效，脚本用 `createRequire('/Users/xiaoxu/Documents/WorkSpace/llm-local/package.json')` 加载 `playwright@1.63.0`。`channel:'chrome'` 在本机不可用（`/Applications/Google Chrome.app` 不存在），脚本已自动回退到 bundled `chromium_headless_shell-1243`，**未下载任何浏览器**。

### 5.2 脚本全文

```javascript
#!/usr/bin/env node
/**
 * 新增模型路由弹窗 —— 布局体检（真实浏览器实测）
 *
 * 用法:
 *   node /tmp/lm-audit.P5skdp/layout-audit.mjs [baseUrl] [--shots <dir>] [--keep-open]
 *   默认 baseUrl = http://127.0.0.1:17888/
 *
 * 退出码: 0 = 布局正常 / 1 = 布局错乱 / 2 = 脚本自身失败（连不上、找不到元素等）
 *
 * 断言:
 *   A1 每个 .create-pick-group 内所有 .create-pick-item 的矩形完全位于分组矩形内, 且互不重叠
 *   A2 弹窗内无可滚动裁切 —— 没有元素的 scrollHeight > clientHeight + 1 且 overflow 为 visible/auto/scroll 造成文本被裁
 *      (只针对文本/内容元素; 显式 overflow:hidden 的容器单独报告, 若其内容溢出则视为裁切)
 *   A3 .create-pick-list 可滚动到底, 且滚动到底后最后一个 .create-pick-item 完整落在弹窗可视区域内
 *
 * 全程只读: 只导航 / 点击「新增模型」打开弹窗 / 测量. 不提交表单, 不点「创建路由」.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const requireFromRepo = createRequire('/Users/xiaoxu/Documents/WorkSpace/llm-local/package.json');
const { chromium } = requireFromRepo('playwright');

const CONFIG_CANDIDATES = [
  `${process.env.HOME}/.local/share/llm-local-gateway/config/providers.json`,
];

function readAdminKey() {
  if (process.env.LLGW_ADMIN_KEY) return process.env.LLGW_ADMIN_KEY;
  for (const f of CONFIG_CANDIDATES) {
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      const k = j?.gateway?.admin_api_key;
      if (typeof k === 'string' && k.length) return k;
    } catch { /* 没有这个文件就跳过 */ }
  }
  return '';
}

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const shotIdx = argv.indexOf('--shots');
const SHOT_DIR = shotIdx >= 0 ? argv[shotIdx + 1] : null;
const BASE_URL = (positional[0] || 'http://127.0.0.1:17888/').replace(/\/?$/, '/');

const pad = (s, n) => String(s).padEnd(n).slice(0, n);
const num = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);

async function main() {
  const adminKey = readAdminKey();
  if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch (e) {
    console.error(`[info] channel 'chrome' 不可用 (${e.message.split('\n')[0]}), 回退 bundled chromium headless shell`);
    browser = await chromium.launch({ headless: true });
  }

  const context = await browser.newContext({
    viewport: { width: 1920, height: 1000 },
    deviceScaleFactor: 1,
  });

  if (adminKey) {
    // 键名来自 ui/src/api.js: ADMIN_KEY_STORAGE = 'llgw_admin_api_key'
    await context.addInitScript((key) => {
      try { localStorage.setItem('llgw_admin_api_key', key); } catch { /* ignore */ }
    }, adminKey);
  } else {
    console.log('[warn] 未读取到 admin key，provider 列表可能为空');
  }

  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });

  const result = { baseUrl: BASE_URL, url: null, measurements: [], rules: [], overflows: [], overlaps: [], asserts: {}, scrollTest: null };

  try {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // 走 hash 路由: #routes => Models / Routing (ui/src/App.jsx)
    await page.evaluate(() => { window.location.hash = 'routes'; });
    await page.waitForSelector('.model-create-btn', { timeout: 30000 });

    // 等 provider 列表真正加载完（按钮可点不代表数据到位）
    await page.waitForTimeout(1500);
    await page.click('.model-create-btn');
    await page.waitForSelector('.create-model-card', { timeout: 15000 });
    await page.waitForSelector('.create-pick-group', { timeout: 15000 });
    await page.waitForTimeout(500);

    result.url = page.url();

    const collect = () => page.evaluate(() => {
      const sels = ['.create-model-card', '.create-pick-list', '.create-pick-group', '.create-pick-group-head',
        '.create-pick-item', '.create-pick-item input', '.create-pick-name', '.type-chip', '.badge.muted'];
      const props = ['display', 'position', 'height', 'maxHeight', 'minHeight', 'overflow', 'overflowY', 'overflowX',
        'padding', 'paddingTop', 'paddingBottom', 'border', 'borderWidth', 'borderRadius', 'lineHeight',
        'flex', 'flexDirection', 'flexWrap', 'flexBasis', 'flexGrow', 'flexShrink', 'gridTemplateColumns', 'gap',
        'boxSizing', 'whiteSpace', 'textOverflow', 'fontSize', 'alignItems', 'alignSelf', 'marginTop', 'marginBottom'];
      const round = (r) => ({ x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100, top: Math.round(r.top * 100) / 100, bottom: Math.round(r.bottom * 100) / 100, left: Math.round(r.left * 100) / 100, right: Math.round(r.right * 100) / 100 });
      const measure = (el, idx, sel) => {
        const cs = getComputedStyle(el);
        const csOut = {};
        for (const p of props) csOut[p] = cs[p];
        return {
          sel, idx,
          cls: el.className && el.className.baseVal === undefined ? el.className : '',
          text: (el.textContent || '').trim().slice(0, 60),
          rect: round(el.getBoundingClientRect()),
          scrollH: el.scrollHeight, clientH: el.clientHeight,
          scrollW: el.scrollWidth, clientW: el.clientWidth,
          offsetH: el.offsetHeight, offsetW: el.offsetWidth,
          cs: csOut,
        };
      };
      const out = [];
      for (const sel of sels) {
        document.querySelectorAll(sel).forEach((el, i) => out.push(measure(el, i, sel)));
      }
      // 分组 -> 成员 结构
      const groups = [...document.querySelectorAll('.create-pick-group')].map((g, gi) => ({
        gi,
        head: (g.querySelector('.create-pick-group-head')?.textContent || '').trim(),
        rect: round(g.getBoundingClientRect()),
        items: [...g.querySelectorAll('.create-pick-item')].map((it, ii) => ({ ii, rect: round(it.getBoundingClientRect()), text: (it.textContent || '').trim().slice(0, 60) })),
      }));
      // 规则清单
      const rules = [];
      const probe = [...document.querySelectorAll('.create-model-card, .create-pick-list, .create-pick-group, .create-pick-group-head, .create-pick-item, .create-pick-item input, .create-pick-name, .type-chip, .badge.muted')];
      for (const sheet of document.styleSheets) {
        let href = sheet.href || '(inline)';
        let list;
        try { list = sheet.cssRules; } catch { rules.push({ href, selector: '(cross-origin, 无法读取)', cssText: '', matchedBy: -1 }); continue; }
        const walk = (ruleList, media) => {
          for (const rule of ruleList) {
            if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules, rule.conditionText || rule.media?.mediaText || media); continue; }
            if (!rule.selectorText) continue;
            let hits = 0;
            for (const el of probe) { try { if (el.matches(rule.selectorText)) { hits++; } } catch { /* 不支持的 selector */ } }
            if (hits > 0) rules.push({ href, selector: rule.selectorText, cssText: rule.cssText.slice(0, 600), matchedBy: hits, media: media || '' });
          }
        };
        walk(list, '');
      }
      return { measurements: out, groups, rules };
    });

    const data = await collect();
    result.measurements = data.measurements;
    result.rules = data.rules;
    result.groups = data.groups;

    // 溢出元素
    result.overflows = await page.evaluate(() => {
      const root = document.querySelector('.create-model-card');
      if (!root) return [];
      const out = [];
      for (const el of root.querySelectorAll('*')) {
        const cs = getComputedStyle(el);
        const vOver = el.scrollHeight > el.clientHeight + 1;
        const hOver = el.scrollWidth > el.clientWidth + 1;
        if (!vOver && !hOver) continue;
        out.push({
          tag: el.tagName.toLowerCase(),
          cls: typeof el.className === 'string' ? el.className : '',
          text: (el.textContent || '').trim().slice(0, 50),
          scrollH: el.scrollHeight, clientH: el.clientHeight,
          scrollW: el.scrollWidth, clientW: el.clientWidth,
          overflow: `${cs.overflow}/${cs.overflowY}/${cs.overflowX}`,
          vOver, hOver,
        });
      }
      return out;
    });

    // 断言 A1: 成员在分组内且互不重叠
    const a1 = [];
    for (const g of result.groups) {
      for (const it of g.items) {
        const inside = it.rect.top >= g.rect.top - 0.5 && it.rect.bottom <= g.rect.bottom + 0.5
          && it.rect.left >= g.rect.left - 0.5 && it.rect.right <= g.rect.right + 0.5;
        if (!inside) a1.push({ group: g.head, gi: g.gi, item: it.text, reason: 'member 越出 group 矩形', groupRect: g.rect, itemRect: it.rect });
      }
      for (let i = 0; i < g.items.length; i++) {
        for (let j = i + 1; j < g.items.length; j++) {
          const a = g.items[i].rect, b = g.items[j].rect;
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 0.5 && oy > 0.5) a1.push({ group: g.head, items: [g.items[i].text, g.items[j].text], reason: '成员互相重叠', overlap: { ox: Math.round(ox * 10) / 10, oy: Math.round(oy * 10) / 10 } });
        }
      }
    }
    result.overlaps = a1;

    // 断言 A2: 弹窗内无元素内容被裁切（scroll > client 且 overflow 不是 visible 才算真裁切；
    // overflow:visible 的 scrollHeight 溢出在 flex 容器上很常见且不可见，不当作裁切）
    const clipped = result.overflows.filter((o) => !o.vOver || !/hidden|auto|scroll|clip/.test(o.overflow.split('/')[0] + o.overflow.split('/')[1]));
    // 更严格: 只看显式 overflow hidden/auto/scroll 的容器上的溢出
    const realClipped = result.overflows.filter((o) => /hidden|auto|scroll|clip/.test(o.overflow));
    result.clipped = realClipped;

    // 断言 A3: 列表滚到底, 最后一项完整可见于弹窗内
    const scrollTest = await page.evaluate(() => {
      const list = document.querySelector('.create-pick-list');
      const card = document.querySelector('.create-model-card');
      const items = [...document.querySelectorAll('.create-pick-item')];
      if (!list || !card || !items.length) return { ok: false, reason: '缺元素' };
      const canScroll = list.scrollHeight > list.clientHeight + 1;
      const before = list.scrollTop;
      list.scrollTop = list.scrollHeight;
      const maxScroll = list.scrollTop;
      const last = items[items.length - 1].getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const fullyInList = last.top >= listRect.top - 0.5 && last.bottom <= listRect.bottom + 0.5;
      const fullyInCard = last.top >= cardRect.top - 0.5 && last.bottom <= cardRect.bottom + 0.5;
      const fullyInViewport = last.top >= -0.5 && last.bottom <= window.innerHeight + 0.5;
      return {
        ok: (fullyInList && fullyInCard && fullyInViewport),
        canScroll, before, maxScroll,
        scrolledBy: maxScroll - before,
        listRect: { top: Math.round(listRect.top), bottom: Math.round(listRect.bottom), h: Math.round(listRect.height) },
        cardRect: { top: Math.round(cardRect.top), bottom: Math.round(cardRect.bottom), h: Math.round(cardRect.height) },
        lastItemRect: { top: Math.round(last.top), bottom: Math.round(last.bottom), h: Math.round(last.height) },
        listScrollH: list.scrollHeight, listClientH: list.clientHeight,
        fullyInList, fullyInCard, fullyInViewport,
        lastItemInfo: (items[items.length - 1].textContent || '').trim().slice(0, 60),
      };
    });
    result.scrollTest = scrollTest;

    // 截图
    if (SHOT_DIR) {
      await page.evaluate(() => { const l = document.querySelector('.create-pick-list'); if (l) l.scrollTop = 0; });
      await page.screenshot({ path: join(SHOT_DIR, 'page-full.png'), fullPage: false });
      const card = await page.$('.create-model-card');
      if (card) await card.screenshot({ path: join(SHOT_DIR, 'dialog.png') });
      await page.evaluate(() => { const l = document.querySelector('.create-pick-list'); if (l) l.scrollTop = l.scrollHeight; });
      await page.waitForTimeout(200);
      if (card) await card.screenshot({ path: join(SHOT_DIR, 'dialog-scrolled-bottom.png') });
      result.shots = SHOT_DIR;
    }

    result.asserts = {
      A1_membersInsideAndNonOverlapping: a1.length === 0,
      A1_violations: a1.length,
      A2_noTextClipping: realClipped.length === 0,
      A2_clippedCount: realClipped.length,
      A3_listScrollsToEndAndLastItemVisible: !!scrollTest.ok,
    };
  } finally {
    if (!flags.has('--keep-open')) {
      await context.close();
      await browser.close();
    }
  }

  report(result);
  const allOk = result.asserts.A1_membersInsideAndNonOverlapping
    && result.asserts.A2_noTextClipping
    && result.asserts.A3_listScrollsToEndAndLastItemVisible;
  if (process.env.AUDIT_JSON) writeFileSync(process.env.AUDIT_JSON, JSON.stringify(result, null, 2));
  process.exit(allOk ? 0 : 1);
}

function report(r) {
  console.log('');
  console.log('='.repeat(120));
  console.log(`布局体检测试: ${r.baseUrl}  ->  ${r.url}`);
  console.log('='.repeat(120));

  console.log('\n--- 1. 元素测量表 ---');
  const hdr = `${pad('selector', 26)}${pad('#', 4)}${pad('x', 8)}${pad('y', 8)}${pad('w', 8)}${pad('h', 8)}${pad('scrollH', 9)}${pad('clientH', 9)}${pad('Δh', 7)}${pad('disp', 12)}${pad('overflowY', 11)}${pad('maxH', 8)}${pad('pad', 14)}${pad('radius', 7)}${pad('lh', 8)}text`;
  console.log(hdr);
  console.log('-'.repeat(hdr.length + 20));
  for (const m of r.measurements) {
    const dh = m.scrollH - m.clientH;
    console.log(
      pad(m.sel, 26) + pad(m.idx, 4) + pad(num(m.rect.x), 8) + pad(num(m.rect.y), 8)
      + pad(num(m.rect.w), 8) + pad(num(m.rect.h), 8) + pad(m.scrollH, 9) + pad(m.clientH, 9)
      + pad(dh > 0 ? `+${dh}` : dh, 7) + pad(m.cs.display, 12) + pad(m.cs.overflowY, 11)
      + pad(m.cs.maxHeight, 8) + pad(m.cs.padding, 14) + pad(m.cs.borderRadius, 7)
      + pad(m.cs.lineHeight, 8) + m.text,
    );
  }

  console.log('\n--- 2. 分组 -> 成员矩形 ---');
  for (const g of r.groups) {
    console.log(`  [group ${g.gi}] "${g.head}"  rect(t=${num(g.rect.top)} b=${num(g.rect.bottom)} h=${num(g.rect.h)})  items=${g.items.length}`);
    for (const it of g.items) {
      const outside = it.rect.top < g.rect.top - 0.5 || it.rect.bottom > g.rect.bottom + 0.5;
      console.log(`      item[${it.ii}] t=${num(it.rect.top)} b=${num(it.rect.bottom)} h=${num(it.rect.h)} ${outside ? '  <<< 越出分组' : ''}  ${it.text}`);
    }
  }

  console.log('\n--- 3. 文本溢出/裁切元素 ---');
  if (!r.overflows.length) console.log('  (无)');
  for (const o of r.overflows) {
    const clipped = /hidden|auto|scroll|clip/.test(o.overflow);
    console.log(`  ${clipped ? '[裁切]' : '[溢出]'} <${o.tag} class="${o.cls}"> scrollH=${o.scrollH} clientH=${o.clientH} scrollW=${o.scrollW} clientW=${o.clientW} overflow=${o.overflow}  "${o.text}"`);
  }

  console.log('\n--- 4. 分组/重叠断言违反 ---');
  if (!r.overlaps.length) console.log('  (无)');
  for (const v of r.overlaps) console.log('  ! ' + JSON.stringify(v));

  console.log('\n--- 5. 列表滚动到底测试 ---');
  console.log('  ' + JSON.stringify(r.scrollTest, null, 2).split('\n').join('\n  '));

  console.log('\n--- 6. 命中元素的 CSS 规则清单 (按样式表顺序) ---');
  const seen = new Set();
  for (const rule of r.rules) {
    const k = rule.href + '|' + rule.selector;
    if (seen.has(k)) continue;
    seen.add(k);
    const body = rule.cssText.replace(/^[^{]+\{/, '{');
    const tag = [];
    if (/max-height/.test(body)) tag.push('限高');
    if (/overflow(-y)?:\s*(hidden|auto|scroll|clip)/.test(body)) tag.push('裁切/滚动');
    if (/border(-width)?:/.test(body) && /border-radius/.test(body)) tag.push('边框圆角');
    if (/display:\s*flex/.test(body) && /flex-direction:\s*column/.test(body)) tag.push('flex-column');
    if (/^\s*\.(create-pick-item|create-pick-group|create-pick-name)\b/.test(rule.selector)) tag.push('弹窗自身规则');
    console.log(`  [${tag.join(',') || '-'}] ${rule.selector}${rule.media ? ' @' + rule.media : ''}`);
    console.log(`        ${body}`);
  }

  console.log('\n--- 7. 断言结果 ---');
  console.log(`  A1 每个 group 内 item 都在 group 矩形内且互不重叠 : ${r.asserts.A1_membersInsideAndNonOverlapping ? 'PASS' : 'FAIL'}  (违反 ${r.asserts.A1_violations})`);
  console.log(`  A2 弹窗内无元素内容被裁切                        : ${r.asserts.A2_noTextClipping ? 'PASS' : 'FAIL'}  (裁切 ${r.asserts.A2_clippedCount})`);
  console.log(`  A3 列表可滚到底且最后一项完整可见                : ${r.asserts.A3_listScrollsToEndAndLastItemVisible ? 'PASS' : 'FAIL'}`);
  const allOk = r.asserts.A1_membersInsideAndNonOverlapping && r.asserts.A2_noTextClipping && r.asserts.A3_listScrollsToEndAndLastItemVisible;
  console.log(`\n  总体: ${allOk ? '布局正常 (exit 0)' : '布局错乱 (exit 1)'}`);
  if (r.shots) console.log(`  截图目录: ${r.shots}/`);
  console.log('');
}

main().catch((e) => {
  console.error('SCRIPT ERROR:', e && e.stack ? e.stack : e);
  process.exit(2);
});
```

---

## 6. 未完成 / 未验证项

| 项 | 状态 | 说明 |
|---|---|---|
| 80 端口的监听进程身份 | **未确认** | 当前 80 无服务（`ERR_CONNECTION_REFUSED`）。已排除 caddy/nginx/frp/traefik 进程、LaunchAgent、系统代理、hosts、网关自身配置。唯一未排除的是 root 域 pf rdr 规则（`sudo -n pfctl -s nat` 需密码）。**不影响根因结论**：布局问题在 17888 上 100% 复现，且线上与工作区 CSS 一致。 |
| 用 `http://127.0.0.1/` 复现用户截图 | **做不到** | 端口无服务。已改为在 17888 上复现，视觉效果与用户描述三点完全吻合（见 `shots/dialog.png`）。 |
| `channel:'chrome'` | **不可用，已回退** | `/Applications/Google Chrome.app` 不存在，Playwright 启动报 `Chromium distribution 'chrome' is not found`。已回退 bundled `chromium_headless_shell-1243`，**未下载浏览器**。 |
| 修复后的真实验收 | **未做（无修复可验）** | 本代理不改文件。反事实注入 H1 已证明修法有效；真正验收需修复方改 `ui/src/styles.css` → 重新构建 → 同步部署目录 → 重跑体检脚本期望 exit 0。 |
| 构建产物同步 | **未做** | 硬约束禁止写部署目录。修复方需自行 `npm run build` 并同步 `ui/dist/` 到 `~/.local/share/llm-local-gateway/ui/dist/`，否则线上仍旧。 |
| 移动端/窄视口 | **未测** | 本次只测 1920×1000（用户截图桌面环境）。`styles.css` 有 `@media (max-width:760px)` 块，但未覆盖 `.create-pick-group`，理论上同 bug 在窄屏同样存在。 |

---

## 附：本次实测未触碰的东西

- 仓库文件：0 修改（`git status --porcelain` 仍为 53 项，与开始时相同；新增只有 `docs/tasks/`，即本报告与截图目录）。
- 部署目录 `~/.local/share/llm-local-gateway`：0 写入。
- 网关进程：未重启（pid 1509 未动）。
- 浏览器：只做了导航、点「＋ 新增模型」、测量、截图。**未点「创建路由」，未提交表单，未勾选保存。**
- HTTP：只发 GET。
- key：从 `~/.local/share/llm-local-gateway/config/providers.json` 的 `gateway.admin_api_key` 读入内存，经 `page.addInitScript` 写入 `localStorage['llgw_admin_api_key']`（键名来自 `ui/src/api.js` 的 `ADMIN_KEY_STORAGE`）。全程未 echo、未打印、未写入任何文件或报告。

---

# REPORT-C：新增模型弹窗错乱 —— git 历史 / 影响面 / 测试覆盖

> 只读排查。未修改仓库任何文件（本报告除外）。所有结论附 commit hash 与文件:行号。
> 分支 `feat/gateway-observability-clean`，HEAD 附近提交：`f334d75`（最新）。

## 0. 结论速览

| 问题 | 结论 |
| --- | --- |
| 哪次提交引入错乱 | **`4dff4f1`（2026-09-24，「feat: 批量导出 / 导入——配置一键迁移到另一台机器」）**。它同时是仓库**根提交**，`CreateModelDialog.jsx` 与 `.create-pick-*` 样式一起落地；此后 18 个改过 `styles.css` 的提交都没有动过这些规则（`git blame` 全部落在 `^4dff4f1`）。 |
| 是 JSX 变了 CSS 没跟上，还是宽选择器误伤 | **都不是**。JSX 与引入时**逐字相同**；仓库里**不存在** `.modal-card label` / `.modal-card > div` 这类宽选择器。错乱来自 `.create-pick-list` 自身：`display:flex; flex-direction:column; max-height:260px`，其直接子项 `.create-pick-group` 未设 `flex-shrink:0`（默认 1），内容超高时子项被**压扁**而不是让容器滚动；子项又带 `overflow:hidden`，于是成员行被裁切。 |
| 7c6e0b1 是否误伤 | **没有**。该提交改的是 `.site-card{overflow}` 与 `.provider-menu-popover{position:fixed}`，`ui/src/styles.css:186-204`（create-*）一行未动。f334d75 只在 588 行后**追加** agent2api 规则。 |
| 工作区未提交改动是否相关 | **不相关**。`git diff HEAD --stat -- ui/src/styles.css ui/src/components/routes/` 输出为空（exit 0），两个文件都干净；HEAD 源码下即可复现（见 §1.4 实测）。 |
| 影响面 | 同一规则只命中 `CreateModelDialog` 一个组件。其余 flex-column + max-height 容器（`.trust-list`、`.chips-scroll`、`.import-warnings`）经实测**不受影响**。附带发现一个独立小 bug：`.create-model-card{width:560px}` 被后面的 `.modal-card{width:520px}` 覆盖，实际宽 520。 |
| 回归 spec | 新增 `tests/e2e/create-model-dialog-layout.spec.js`：复用 `startE2EApp()`，用 `POST /api/providers` 造 4 个不同 base_url 的 provider → 出现 4 个分组；断言「每个 `.create-pick-item` 的 box 落在自己 `.create-pick-group` 的 box 内 / item 之间不重叠 / 高 4 组时列表可滚动且滚到底最后一项完整可见」。命令 `CI=1 npx playwright test tests/e2e/create-model-dialog-layout.spec.js`（本机无 Google Chrome，必须带 `CI=1`，见 §3.4）。 |

---

## 1. Git 考古

### 1.1 这两个文件的历史

```
$ git log --follow --oneline -- ui/src/components/routes/CreateModelDialog.jsx
4dff4f1 feat: 批量导出 / 导入——配置一键迁移到另一台机器

$ git log --oneline -- ui/src/styles.css          # 18 次
f334d75 7c6e0b1 e41c88e 0c9a230 7ab1900 605ba98 e344aff 0aa14bb a7cf279
60db6ec 485b35d 9ddd8b0 a783588 7fc55a5 b2bfde8 cdcb3d1 c13c3b9 4dff4f1

$ git rev-list --max-parents=0 HEAD
4dff4f1...      # 4dff4f1 是根提交（无父），仓库全量历史从它开始
```

- `CreateModelDialog.jsx`：只有 `4dff4f1` 一个提交，之后 **0 次修改**。
  `git show 4dff4f1:ui/src/components/routes/CreateModelDialog.jsx | diff - <工作区文件>` → 无输出（**逐字相同**，87 行）。
- 与弹窗分组有关的 JS 逻辑改过两次（不影响布局，只影响分组名/顺序）：
  - `8a51c45` 2026-09-30 `fix: 新增模型弹窗的站点分组名和成员对不上号`（`ui/src/providerGroups.js` 改分组名推导）
  - `7c6e0b1` 2026-10-29（`providerGroups.js` 排序器改 `Intl.Collator('zh-Hans-CN')`）

### 1.2 弹窗样式的归属（`git blame`）

```
$ git blame -L186,204 --date=short -- ui/src/styles.css
^4dff4f1 (2026-09-24 186) .create-model-card { width: 560px; }
^4dff4f1 (2026-09-24 187) .create-model-head { ... }
^4dff4f1 (2026-09-24 189) .create-model-hint { ... }
^4dff4f1 (2026-09-24 190) .create-model-label { ... }
^4dff4f1 (2026-09-24 194) .create-pick-list { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; ... }
^4dff4f1 (2026-09-24 195) .create-pick-group { background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
^4dff4f1 (2026-09-24 196) .create-pick-group-head { ... }
^4dff4f1 (2026-09-24 197) .create-pick-item { display: flex; align-items: center; gap: 8px; padding: 6px 10px; ... }
^4dff4f1 (2026-09-24 201) .create-pick-item input[type="checkbox"] { ... width: 14px; height: 14px; ... }
^4dff4f1 (2026-09-24 202) .create-pick-name { ... }

$ git blame -L803,813 -- ui/src/styles.css
^4dff4f1 (2026-09-24 803) .modal-backdrop { position: fixed; inset: 0; z-index: 100; ... padding: 10vh 16px 16px; overflow-y: auto; }
^4dff4f1 (2026-09-24 809) .modal-card { ... padding: 16px; width: 520px; max-width: 100%; ... }
```

`git log -L186,204:ui/src/styles.css` 也只输出 `4dff4f1` 一条 —— 这 19 行自引入起从未被改写。

### 1.3 逐提交对照表（关键规则 × 提交）

方法：对 18 个改过 `styles.css` 的提交逐个 `git show <c>:ui/src/styles.css`，抽取 `.create-*` / `.modal-*` / `.type-chip` / `.badge` / `input` / `.row` / `.icon-btn` 块，并额外用脚本按「节点 + 类名 + 祖先」匹配出所有会命中弹窗 DOM 的规则（命中数 **恒为 34 条**，18 个提交**零增减**）。

| 提交 | 日期 | 对 `styles.css` 的实质改动 | 是否触及弹窗规则 |
| --- | --- | --- | --- |
| `4dff4f1` | 2026-09-24 | 首次引入 `create-*`（186-204）+ `.modal-backdrop`/`.modal-card`（803-813）+ `.type-chip`（483-491）+ `.badge`（84-88）+ `input,select,textarea`（90-94）+ `.row`（106-107）+ `.icon-btn`（252-260） | **引入**（错乱从此开始） |
| `c13c3b9` | 2026-10-19 | `.fleet-row code` 等首页规则 | 否 |
| `cdcb3d1` | 2026-10-19 | 首页折叠区/标签限量 | 否 |
| `b2bfde8` | 2026-10-19 | `.credential-group` 等 | 否 |
| `7fc55a5` | 2026-10-19 | `.provider-row-disabled`、`.site-missing-btn` | 否 |
| `a783588` | 2026-10-19 | `.usage-trend*`、`.radar-empty` | 否 |
| `9ddd8b0` | 2026-10-20 | `.provider-row-blocked` | 否 |
| `485b35d` | 2026-10-20 | `.site-card*`（`overflow:hidden` 此时加入）、`.admin-key-hint` | 否（选择器限定 `.site-card`） |
| `60db6ec` | 2026-10-20 | `.model-pills`、`.scan-*` 收敛；删掉 `.model-active`/`.route-health-summary` 等 | 否（无全局 overflow/限高变化；`create-*` 块原样保留） |
| `a7cf279` | 2026-10-20 | `.usage-trend-yaxis`（`height:76px` + column） | 否（不同 DOM） |
| `0aa14bb` | 2026-10-20 | `.num{text-align:right}` | 否 |
| `e344aff` | 2026-10-20 | `.budget-*` | 否 |
| `605ba98` | 2026-10-21 | 新增 `.modal-card.scan-dialog`（双类，515）、`.scan-dialog*`、`.confirm-backdrop{z-index:300}`；**删** `.scan-status`/`.scan-fail-*` | 否（新增规则均限定 `.scan-dialog` / `.confirm-*`） |
| `7ab1900` | 2026-10-21 | `.dot.*`、`.scan-site-tag`、`.cell-truncate` | 否 |
| `0c9a230` | 2026-10-21 | `.model-problem-chip` | 否 |
| `e41c88e` | 2026-10-21 | `.form-field-stack`、`.form-hint*` | 否 |
| `7c6e0b1` | 2026-10-29 | `.site-card{overflow}` 移除、`.provider-menu-popover{position:fixed}`、`.toast.warn` | **否**（见下） |
| `f334d75` | 2026-10-29 | **追加** `.modal-card.agent2api-dialog`（594）+ `.agent2api-*`（595-625） | 否（纯新增，且双类限定） |

对 `7c6e0b1` 的专门核对（任务书怀疑它动了全局 overflow/限高）：

```
$ git show 7c6e0b1 -- ui/src/styles.css | grep -E '^[+-]' | grep -E 'create-|modal-card|modal-backdrop|overflow|max-height|min-height'
-.site-card { padding: 0; overflow: hidden; }
+.site-card { padding: 0; }
-.provider-menu-popover { position: absolute; ... }
+.provider-menu-popover { position: fixed; z-index: 40; ... overflow-y: auto; ... }
```

改动只落在 `.site-card` / `.provider-menu-popover` / `.toast`，与弹窗无交集。`f334d75` 的 diff 只有 `@@ -588,6 +588,38 @@` 一处纯追加。`605ba98` 虽新增两条 `height: 80vh + flex-direction: column` 的弹窗规则，但都要求 `.modal-card.scan-dialog` 双类，不命中 `.create-model-card`。

**排除：「某条宽选择器后来被改宽」这一假设。** 全库 `styles.css` 中不存在 `.modal-card label`、`.modal-card > div`、`.modal-card div`、`.modal-card *` 这类规则；命中弹窗 label/div/input 的只有各组件自己的类名规则与三条全局规则（`input,select,textarea`、`.row`、`*{box-sizing}`）。

### 1.4 根因定位（只读实测，用于确认「从引入起就坏」）

把**真实的** `CreateModelDialog.jsx` 用 esbuild 打出来 + 真实的 `ui/src/styles.css`，用 Playwright 渲染后量 box（22 个 provider / 12 个分组，与 `config/providers.json` 的 22 条 / 12 个 base_url 分组同规模）：

```
$ node /tmp/real-dialog-probe.mjs        # exit 0
AS-IS   {"list":{"h":260,"clientH":260,"scrollH":260,"scrollable":false},
         "groupH":[20,15,10],"clippedGroupCount":12,
         "itemsOutsideTheirGroup":22,"lastItemBottom":581,"listBottom":532}
FIX flex-shrink:0
        {"list":{"clientH":260,"scrollH":1128,"scrollable":true},
         "groupH":[124,92,60],"clippedGroupCount":0,"itemsOutsideTheirGroup":0}

$ node /tmp/dayone.mjs                   # exit 0：4dff4f1 的 CSS vs HEAD 的 CSS
4dff4f1-CSS {"groupHeights":[20,15,10],"clippedGroups":12,"itemsOutsideGroup":22,"scrollable":false}
HEAD        {"groupHeights":[20,15,10],"clippedGroups":12,"itemsOutsideGroup":22,"scrollable":false}
```

结论：**用引入当天的 CSS 渲染，症状与今天完全一致**；只在运行时补一条 `.create-pick-group{flex-shrink:0}` 就全部消失。

阈值（`node /tmp/thresh.mjs`，exit 0，1 个 provider/组）：

| 分组数 × 每组成员 | 内容高 | 列表 clientH/scrollH | 分组高 | 是否裁切 |
| --- | --- | --- | --- | --- |
| 3×1 | 190 | 196 / 196 | 60 | 否 |
| 4×1 | 256 | 260 / 260 | 59 | 否（刚好放得下） |
| 5×1 | 322 | 260 / 260 | **46** | **是** |
| 12×2 | — | 260 / 260 | **14** | **是** |
| 6×2 | 580 | 260 / 260 | **37** | **是** |

机制（可复核）：
1. `.create-pick-list`（`ui/src/styles.css:194`）是 `display:flex; flex-direction:column; max-height:260px; overflow-y:auto`；
2. 直接子项 `.create-pick-group`（`:195`）没有 `flex-shrink:0`，flex 默认 `flex-shrink:1` → 内容总高超过 260px 时**每个分组被等比压缩**（14–46px），而不是溢出；
3. 因为子项被压扁而非溢出，列表的 `scrollHeight === clientHeight === 260` → **`overflow-y:auto` 从不触发，列表根本不可滚动**（这就是「底部截断/滚不动」）；
4. 分组又带 `overflow:hidden`（`:195`），被压到 14–20px 的分组只剩 `border + radius + 分组头残影` 可见 —— 正是「一条条带边框圆角的窄条」；成员行（`.create-pick-item`，`:197`）连同 `type-chip`/`create-pick-name` 被裁在这条窄条外，相邻分组的残行在视觉上互相重叠/截断。

同类写法在本仓库**有 7 处** flex-column，但只有这一处同时满足「column + max-height + 子项无 shrink:0 + 子项 overflow:hidden」，因此只有它坏（见 §2.3）。

### 1.5 附带发现（独立小 bug，不影响上面三条现象）

`ui/src/styles.css:186` `.create-model-card { width: 560px }` 与 `:809` `.modal-card { width: 520px }` **同为单类选择器、特异度相同，后者在文件更靠后 → 560px 被覆盖**。实测渲染宽度：

```
$ node /tmp/w.mjs     # exit 0
{ a: 520,  b: 520,  c: 460,  d: 880 }
   ^create-model-card  ^import-card  ^confirm-card  ^scan-dialog
```

`.import-card{width:480px}`（`:207`）同样被 `.modal-card` 覆盖（480→520）；`.confirm-card{460}` 因定义在 `:816`（`.modal-card` 之后）而生效。`605ba98` 的注释已经踩过这个坑（「双类选择器：.modal-card 的 520px 定义在后面，单类会被它盖掉」），但 `create-model-card` / `import-card` 一直没改。所以弹窗比设计意图窄 40px —— 会让每行更早换行，但不是裁切的原因（`flex-shrink` 那条与宽度无关：4000px 宽也裁）。

---

## 2. 影响面

### 2.1 同名 class 使用处

`grep -rn 'create-pick\|create-model\|type-chip\|badge muted\|observe-hint' ui/src`

| 文件:行 | 结构 | 判定 |
| --- | --- | --- |
| `ui/src/components/routes/CreateModelDialog.jsx:52-75` | `.create-pick-list` > `.create-pick-group` > `.create-pick-group-head` + `label.create-pick-item`(checkbox + `.type-chip` + `.create-pick-name` + `.badge.muted`) | **确认受影响**（三症状全在此） |
| `.../CreateModelDialog.jsx:77-83` | `.row.create-model-actions` | 不受影响（`.row` 是 flex row，且不在 max-height 容器内） |
| `ui/src/pages/ProvidersPage.jsx:1122` | `.create-model-head`（h3 + `.icon-btn`）——导入确认弹窗 | 不受影响（不在 flex-column/max-height 容器内）；仅受 §1.5 的 `.import-card` 宽度覆盖影响（480→520，视觉差异，非错乱） |
| `ui/src/pages/ProvidersPage.jsx:1155` | `.row.create-model-actions` ——同上 | 不受影响 |
| `ui/src/components/SiteCards.jsx:26,28` | `.type-chip` / `.badge.muted` 在 `.site-entry`（flex row）里 | 不受影响 |
| `ui/src/pages/ProvidersPage.jsx:771,918,967` | `.type-chip`（表格 td / 表单 / 类型行） | 不受影响 |
| `ui/src/pages/TestConsolePage.jsx:274` | `.type-chip`（未带 `--type` 修饰） | 不受影响（无背景色，只是 11px 圆角文本） |
| `ui/src/components/routes/ModelCard.jsx:143,145` | `.badge.ok/.warn` | 不受影响 |
| `ui/src/components/overview/ProviderGrid.jsx:24`、`Agent2ApiPage.jsx:400,532,647,687`、`FreeRadarPage.jsx:122,161`、`FingerprintPage.jsx:143`、`AssistantPage.jsx:122`、`observe/LogEntry.jsx:11,41,43,44,47,50`、`observe/TokenUsageCard.jsx:203` | `.badge.muted` | 不受影响（`display:inline-block`，无裁剪） |
| `ui/src/components/routes/ScanDialog.jsx:96,198,208,230,247,268,272,281,286`、`ScanPanel.jsx:57,61,80`、`SettingsPage.jsx:261`、`observe/*`、`pages/OverviewPage.jsx` 多处 | `.observe-hint` | 不受影响（只 `color`/`font-size`/`margin`） |

`.create-pick-*` 与 `.create-model-card/hint/label/error` 在 `ui/src` 内**只有 `CreateModelDialog.jsx` 一处**使用（`.create-model-head`/`-actions` 另被 ProvidersPage 导入弹窗复用）。

### 2.2 弹窗容器类使用处

| 文件:行 | 结构 | 判定 |
| --- | --- | --- |
| `ui/src/components/routes/CreateModelDialog.jsx:25,27` | `.modal-backdrop` > `form.modal-card.create-model-card` | **确认受影响** |
| `ui/src/components/routes/ScanDialog.jsx:85,87` | `.modal-card.scan-dialog`（`height:80vh; flex-column; overflow:hidden`，`:515`） | 不受影响：正文 `.scan-dialog-body{flex:1;min-height:0;overflow-y:auto}`（`:516`），页眉/页脚不缩。实测 `cardH:720, bodyClientH:616, bodyScrollH:1604, scrollable:true`，`headClientH===headScrollH`（`node /tmp/shrink2.mjs` exit 0） |
| `ui/src/agent2api/Agent2ApiDiagnosticsDialog.jsx:100,102` | `.modal-card.agent2api-dialog`（`:594`） | 不受影响：tabs/foot 显式 `flex-shrink:0`（`:595,613`），body 复用 `.scan-dialog-body` |
| `ui/src/pages/ProvidersPage.jsx:890-891` | 编辑 provider `.modal-card`（520px，表单流式） | 不受影响 |
| `ui/src/pages/ProvidersPage.jsx:1120-1121` | `.modal-card.import-card` | 不受影响（弹窗本身）；宽度被覆盖见 §1.5 |
| `ui/src/confirm.jsx:63,66` | `.modal-backdrop.confirm-backdrop` + `.modal-card.confirm-card` | 不受影响（实测 460px，`z-index:300` 生效） |

### 2.3 其余「flex column + 限高」容器实测（同样的写法，为什么没坏）

```
$ node /tmp/multi-probe.mjs      # exit 0
checkbox        {"w":14,"h":14,...}                       # 全局 input 规则的 padding/border 被 .create-pick-item input[type=checkbox] 的 width/height 抵掉，勾选框正常 14px
trust-list      {"clientH":170,"scrollH":226,"scrollable":true}    # flex-wrap:wrap → 换行而非压缩
model-chips     {"display":"flex","clientH":101,"scrollH":101}     # flex-wrap:wrap，无 height 约束冲突
import-warnings {"display":"block","clientH":158,"scrollH":400,"scrollable":true}  # 块级 → 正常滚动
scan-dialog     {"cardH":720,"bodyScrollable":true}
```

| 规则 | 文件:行 | 为什么不受同一条规则命中 |
| --- | --- | --- |
| `.trust-list` | `styles.css:671` | `flex-wrap: wrap`，子项是 inline 内容不设 shrink 竞争；高度不足时换行，纵向滚动正常（实测 `scrollable:true`） |
| `.model-chips` + `.chips-scroll` | `:624` / `:586` | 同上 `flex-wrap:wrap`，`max-height:130px` 下正常滚动（实测 `scrollable:true`） |
| `.import-warnings` | `:210` | `display:block`（默认），不是 flex 容器 |
| `.detail-grid div` | `:448` | flex-column 但**无限高**，不会被压 |
| `.connect-list` / `.fleet-block` / `.toast-stack` / `.routing-preview-provider` | `:646` / `:915` / `:839` / `:726` | flex-column 均无限高 |
| `.usage-trend-yaxis` | `styles.css:1001`（`display:flex;flex-direction:column;height:76px`） | **潜在同类写法**，但只有 3 个 10px 文本、`scrollHeight` 11px vs `clientHeight` 10px，实测 `clipped:false`；加第 4 个刻度或改字号就会露馅。**可能**受同一模式影响（低风险） |
| `.scan-suggest-list` / `.scan-low-body` | `:561` / `:574` | `display:grid`，子项不受 flex-shrink 影响 |
| `.table-scroll` | `:80` | 块级 + `overflow-x:auto`，不同机制 |

结论：**影响面收敛为单个组件**（`CreateModelDialog`），外加一个独立的宽度覆盖 bug（`create-model-card` / `import-card`）和一处低风险同构写法（`.usage-trend-yaxis`）。

---

## 3. 测试覆盖与回归方案

### 3.1 现有 e2e 怎么起应用

`tests/e2e/start-app.mjs`（115 行，`export async function startE2EApp(gatewayPort = 0)`）：

1. `fs.mkdtempSync(os.tmpdir()/llgw-e2e-)` 建临时目录；
2. 起一个**假上游** HTTP server（随机端口）：`GET /v1/models` 返回 `demo-model` + `new-upstream-model`；`POST /v1/chat/completions` 回 `E2E OK`；其它 404；
3. 生成测试配置写入 `<tmp>/providers.json`：`gateway.local_api_key='e2e-local-key'`、`admin_api_key='e2e-admin-key'`、`port:0`、关闭自动扫描、`persistent_logs:false`；**只种 1 个 provider**（id `demo`，base_url 指向假上游）+ 1 条路由 `demo-model`；
4. `createApp(cfg, { configPath, ledgerPath, catalogPath, logPath })` 全部指向临时目录；
5. `listen(gateway, 0)` 后把真实端口写回 `cfg.gateway.port` 再 `app.saveConfig()`（注释解释了原因：否则保存 provider 后热重载把占位 0 判为非法）；
6. 返回 `{ baseURL, close }`；`close` 停调度器、`unwatchFile`、关两个 server、删临时目录。

UI 来自**构建产物**：`server/src/app.js:215-220` `express.static(path.join(ROOT,'ui','dist'))` + SPA fallback → 必须先 `npm run ui:build`（`test:e2e` 脚本已串好：`"test:e2e": "npm run ui:build && playwright test"`）。`ui/dist/` 在 `.gitignore`，本机现存构建（2026-11-20）已包含 `agent2api-dialog` / `provider-menu-popover{position:fixed}` 等最新规则，但**是否与当前 `styles.css` 完全一致无法从构建产物证明**，跑 e2e 前应重新 build。

admin key 注入：spec 用
```js
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('llgw_admin_api_key', 'e2e-admin-key'));
});
```
（`ui/src/api.js:3` 读的就是这个键，`Authorization: Bearer <key>`。）

`playwright.config.js`：`testDir:'./tests/e2e'`、`fullyParallel:false`、`channel: process.env.CI ? undefined : 'chrome'`、`use.browserName:'chromium'`。CI 里（`.github/workflows/ci.yml:56-70`）先 `npx playwright install --with-deps chromium` 再 `npm run test:e2e`（CI 环境变量在，故用捆绑 chromium）。

### 3.2 现有覆盖

- **唯一 spec**：`tests/e2e/management-flow.spec.js`（75 行）—— 首页→Providers→Models/Routing→扫描→`code.model-chip` → `.confirm-card` 创建路由→测试控制台→首页。
- 它**从未打开 `CreateModelDialog`**：`grep 新增模型|create-pick|create-model-card tests/e2e/` 无命中。它走的创建路径是 `.model-chip` + `.confirm-card`（第 54-59 行），即「扫描发现新模型后一键注册」，与 `＋ 新增模型` 弹窗是两条不同代码路径。
- 因此：**弹窗零覆盖**，包括布局、分组、勾选、创建。

### 3.3 静态断言先例（`tests/*.test.js`，55 个文件）

| 现有写法 | 文件 | 说明 |
| --- | --- | --- |
| **读源文件文本 + 正则断言**（唯一先例） | `tests/proxy-start-scripts.test.js:6-7,12-17` | `const readScript=(n)=>fs.readFileSync(path.join(ROOT,'scripts',n),'utf8')`，然后 `assert.match(source, /\$env:LOCAL_LLM_GATEWAY_EGRESS_PROXY = \$effectiveProxy/)` |
| 直接 import UI 纯逻辑模块 | `tests/providerGroups.test.js:9`、`scanSummary.test.js:6`、`routeChain.test.js:3`、`healthState.test.js:3`、`modelOrder.test.js:3`、`tokenUsage.test.js:4`、`popover-position.test.js:8`、`provider-form.test.js:5`、`latencyTimeline.test.js:4`、`agent2api-logs.test.js:6`、`agent2api-format.test.js:3`、`failureBanner.test.js:3` | `import ... from '../ui/src/xxx.js'` |
| **渲染级**（esbuild 打包 JSX + `react-dom/server` 渲 HTML 后断言） | `tests/agent2api-dialog-render.test.js:18-43`（`loadComponent` + `renderToStaticMarkup`），用例见同文件 83 行起 | 不引 jsdom。**这是最接近本次需求的先例**：能断言 DOM 结构，但不能算布局（无真实排版） |

**没有任何测试读过 `ui/src/styles.css`**。所以「样式回归」目前是 0 覆盖；`node --test` 这一层最多能做到「断言关键声明存在/存在且成对」，真正的几何断言只能落在 Playwright。

### 3.4 回归测试方案

#### 方案 A（推荐，几何断言）：`tests/e2e/create-model-dialog-layout.spec.js`

为什么需要 ≥4 个不同站点的 provider：`groupProviders`（`ui/src/providerGroups.js:110`）按 `siteKeyOf`=`normalizeBaseUrl(base_url)` 分组（`:42-57`，协议/主机大小写、默认端口、末尾斜杠归一化；路径与 query 保留），所以**每个不同 base_url 就是一个分组**（`.create-pick-group`）。实测阈值：4 组×1 成员刚好放得下（256/260），**5 组×1 成员**起开始压缩（46px）。为了在现状（有 bug）下必然失败、修好后必然通过，建议造 **5 个不同 base_url 的 provider**；若还想覆盖「多成员组」，用 4 组 × 2 成员（内容 4×92+3×8=392 > 260，同样触发）。

不修改 `start-app.mjs`（共享文件，且它只种 1 个 provider）：在 spec 里用 admin API 追加 provider（写进临时配置，`close()` 时随临时目录一起删）。

```js
// tests/e2e/create-model-dialog-layout.spec.js
import { expect, test } from '@playwright/test';
import { startE2EApp } from './start-app.mjs';

const ADMIN_KEY = 'e2e-admin-key';           // 与 start-app.mjs 的 gateway.admin_api_key 一致
let baseURL;
let closeApp;

test.beforeAll(async () => {
  const inst = await startE2EApp();
  baseURL = inst.baseURL;
  closeApp = inst.close;
});
test.afterAll(async () => { await closeApp?.(); });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('llgw_admin_api_key', 'e2e-admin-key'));
});

// 每个不同的 base_url 就是一个 .create-pick-group（providerGroups.siteKeyOf）。
// 5 个组才能稳定超过 .create-pick-list 的 260px 限高，压出 flex 压缩问题。
const EXTRA = [1, 2, 3, 4].map((i) => ({
  id: `layout-site-${i}`,
  name: `布局站 ${i}`,
  type: 'openai-chat',
  base_url: `https://layout-${i}.example.com/v1`,
  api_key: 'layout-test-key',
  enabled: true,
}));

test('新增模型弹窗：分组不被压扁、成员行不越界、列表可滚到底', async ({ page, request }) => {
  for (const p of EXTRA) {
    const res = await request.post(`${baseURL}/api/providers`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      data: p,                               // 必须是 JSON content-type（app.js 的 CSRF 收口）
    });
    expect(res.status(), `创建 ${p.id} 应该成功`).toBe(201);
  }

  await page.goto(baseURL);
  await page.getByRole('button', { name: 'Models / Routing' }).click();
  await page.getByRole('button', { name: /新增模型/ }).click();

  const list = page.locator('.create-pick-list');
  const groups = page.locator('.create-pick-group');
  await expect(list).toBeVisible();
  expect(await groups.count()).toBeGreaterThanOrEqual(5);

  // 断言 1：每个分组不得被压缩 —— 组高 >= 组内 scrollHeight（内容整体装得下）
  for (let i = 0; i < await groups.count(); i += 1) {
    const g = groups.nth(i);
    const m = await g.evaluate((el) => ({ h: el.getBoundingClientRect().height, scroll: el.scrollHeight }));
    expect(m.scroll, `分组 ${i} 高度被压缩：${m.h}px < 内容 ${m.scroll}px`).toBeLessThanOrEqual(m.h + 1);
  }

  // 断言 2：每个成员行完整落在自己分组的 box 内
  const items = page.locator('.create-pick-item');
  const n = await items.count();
  expect(n).toBeGreaterThanOrEqual(5);
  for (let i = 0; i < n; i += 1) {
    const { item, group } = await items.nth(i).evaluate((el) => {
      const a = el.getBoundingClientRect();
      const b = el.closest('.create-pick-group').getBoundingClientRect();
      return { item: { top: a.top, bottom: a.bottom }, group: { top: b.top, bottom: b.bottom } };
    });
    expect(item.top, `第 ${i} 行顶部越出分组`).toBeGreaterThanOrEqual(group.top - 1);
    expect(item.bottom, `第 ${i} 行底部被分组裁切`).toBeLessThanOrEqual(group.bottom + 1);
  }

  // 断言 3：成员行互不重叠（按视觉顺序 top 单调递增，且每行高度 >= 24px）
  const boxes = await items.evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, h: r.height };
  }));
  boxes.sort((a, b) => a.top - b.top);
  for (let i = 0; i < boxes.length; i += 1) {
    expect(boxes[i].h, `第 ${i} 行高度 ${boxes[i].h}px，疑似被压扁`).toBeGreaterThanOrEqual(24);
    if (i > 0) expect(boxes[i].top, `第 ${i} 行与上一行重叠`).toBeGreaterThanOrEqual(boxes[i - 1].bottom - 0.5);
  }

  // 断言 4：内容超出时列表可滚动，滚到底后最后一行完整可见
  const scroll = await list.evaluate((el) => ({ clientH: el.clientHeight, scrollH: el.scrollHeight }));
  expect(scroll.scrollH, '内容超出却不可滚动（flex 子项被压缩）').toBeGreaterThan(scroll.clientH + 1);
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = items.last();
  await expect(last).toBeInViewport();
  const lastBox = await last.boundingBox();
  const listBox = await list.boundingBox();
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1);

  // 断言 5：勾选仍然可用（布局修复不能顺手把点击目标压成 0 高）
  await expect(page.getByText('0 已选')).toBeVisible();
  await items.first().click();
  await expect(page.getByText('1 已选')).toBeVisible();
});
```

实现要点（写 spec 的人照着做即可）：
- 断言 1/2/3 在**现状**下必然失败：实测 12 组时每组高 14px、`scrollHeight` 91px，22 个成员行的 `top/bottom` 全部越出所属分组（`itemsOutsideTheirGroup: 22`）。
- 断言 4 是「列表底部截断」的直接回归：现状 `scrollH === clientH === 260`（`scrollable:false`），修复后 `scrollH 1128 > clientH 260`。
- 断言 5 防止过度修复（例如给分组加 `overflow:hidden; max-height:0` 之类把行压成 0 高）。
- `request.post` 走真实网关的 `POST /api/providers`（`server/src/routes/admin.js:91-117`），校验 `validateProviderConfig`（`server/src/config/loader.js:94`）：`id` 非空、`type` 属于三类之一、`base_url` 必须是合法 http/https 且不含 query/fragment —— 上面 `https://layout-N.example.com/v1` 满足。
- `page.request` 不共享页面 cookie/localStorage，所以显式带 `Authorization`；CSRF 中间件（`server/src/app.js:162-170`）要求 `Content-Type: application/json`，Playwright 传 `data` 对象时自动带。

运行命令：

```bash
# 本机（没装 Google Chrome，config 默认 channel:'chrome' 会直接报 "Chromium distribution 'chrome' is not found"）
CI=1 npx playwright test tests/e2e/create-model-dialog-layout.spec.js

# 或在有 Chrome 的机器 / CI 上走标准入口（会先构建 ui/dist）
npm run test:e2e -- tests/e2e/create-model-dialog-layout.spec.js
# 等价于 npm run ui:build && npx playwright test
```

> 本机实测限制：`ls /Applications/Google Chrome.app` → No such file or directory，而 `playwright.config.js:12` 在非 CI 下强制 `channel:'chrome'`，所以这台机器上 **`npm run test:e2e` 会因找不到 Chrome 失败**，必须 `CI=1`（此时用已安装的 `chromium-1243`，路径由 `chromium.executablePath()` 解析到 `~/Library/Caches/ms-playwright/`）。这条也算本次排查的附带发现。

#### 方案 B（低成本先手，纯 `node --test` 静态断言）

在 `tests/create-model-dialog-css.test.js` 里照 `tests/proxy-start-scripts.test.js` 的写法断关键声明（能挡住「有人把 `flex-shrink:0` 删了」这类回归，但**不能**证明渲染正确，只能当护栏）：

```js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'ui/src/styles.css'), 'utf8');

test('新增模型弹窗：flex 列里的分组不得被压缩', () => {
  assert.match(css, /\.create-pick-list\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css, /\.create-pick-list\s*\{[^}]*max-height:/);
  // 有 max-height 的 flex column 里，直接子项必须显式拒绝收缩
  assert.match(css, /\.create-pick-group\s*\{[^}]*flex-shrink:\s*0/);
});
```

运行：`node --test tests/create-model-dialog-css.test.js`（exit 0 / 1）。

#### 建议的组合

1. 先落方案 A（真正的几何回归，能抓住这次的全部三个症状）；
2. 方案 B 作为「改 CSS 时别把 `flex-shrink:0` 删掉」的廉价护栏，和 `npm test` 一起跑；
3. 若要覆盖 §1.5 的宽度覆盖问题，可在方案 A 里加一条：`expect((await page.locator('.create-model-card').boundingBox()).width).toBe(560)`（现状实测 520，会红）。

---

## 4. 不确定 / 未覆盖

- **真实浏览器目视**不在本报告范围（子代理 B 负责线上实测）。本报告的几何数据来自「真实 JSX + 真实 `styles.css` + Playwright 捆绑 Chromium 1280×900」，与线上环境（真实 Chrome、可能不同缩放/字体）可能有 ±1–2px 差异；结论方向（分组被压到 14–46px、列表不可滚动）不受影响。
- 线上 `ui/dist` 是本机 2026-11-20 的构建；本报告用 **`ui/src/styles.css` 源文件**渲染。若线上跑的是旧构建，症状应一致（`4dff4f1` 的 CSS 与今天逐字相同，§1.4 已交叉验证），但未在线上环境复核。
- `git log` 起点即 `4dff4f1`（根提交），所以「引入前是否正常」无法用 git 证明；只能证明「引入当天的样式与今天一致，且当天就坏」。
- 阈值表是 1280×900 视口 + 默认字体的实测；不同字号/系统字体下 4 组可能就已裁切（内容高 256 距 260 只差 4px），故回归用例建议用 ≥5 组，不要卡在 4 组边界。
- 未运行 `npm run test:e2e` / `npm test`（只读任务，且会触发 `ui:build` 写 `ui/dist`）。§3.4 的命令是**建议**，尚未在本机执行。

## 5. 本次使用的验证命令与退出码

| 命令 | 退出码 | 作用 |
| --- | --- | --- |
| `git log --follow --oneline -- ui/src/components/routes/CreateModelDialog.jsx` | 0 | 只有 `4dff4f1` |
| `git blame -L186,204/-L803,813 -- ui/src/styles.css` | 0 | 全部 `^4dff4f1` |
| `git diff HEAD --stat -- ui/src/styles.css ui/src/components/routes/` | 0（空输出） | 工作区干净，未提交改动未触及这两个文件 |
| `git log --oneline f334d75..HEAD -- ui/src/styles.css` | 0（空输出） | HEAD 之后无新 CSS 提交 |
| `git show <c>:ui/src/styles.css \| grep -nE '^(input,select\|\.badge\|\.type-chip\|\.row\|\.icon-btn\|\.modal-card\|\.modal-backdrop)'`（6 个提交） | 0 | 全局规则逐提交文本相同 |
| `node /tmp/real-dialog-probe.mjs` | 0 | 现状 vs `flex-shrink:0` 的 box 对比 |
| `node /tmp/dayone.mjs` | 0 | `4dff4f1` CSS vs HEAD CSS，症状相同 |
| `node /tmp/thresh.mjs` | 0 | 裁切阈值（4 组 OK / 5 组起坏） |
| `node /tmp/multi-probe.mjs` | 0 | 其余 flex-column 容器、checkbox 尺寸 |
| `node /tmp/shrink2.mjs` | 0 | `scan-dialog` 页眉不缩 |
| `node /tmp/w.mjs` | 0 | 弹窗实际宽度 520/520/460/880 |

探针脚本都在 `/tmp`（仓库外），未写入仓库；其中渲染用的 `CreateModelDialog.jsx` 与 `styles.css` 均**只读**加载。
