import { expect, test } from '@playwright/test';
import http from 'node:http';
import { startE2EApp } from './start-app.mjs';

// 路由条目身份（provider + upstream_model）的浏览器级验证。
//
// 所有状态都在 startE2EApp 的临时配置目录里：真实 gateway 进程内实例 +
// 本地假上游（127.0.0.1 随机端口），不读写仓库 config/，也不碰真实上游。
// 断言只走「用户真能点到的控件」和同一实例的管理接口，不 mock fetch。
//
// 覆盖：
//   1. 新增模型弹窗里同一 provider 勾两个不同上游 -> 两条独立路由行；
//   2. 禁用/移除其中一行，另一行原样保留（含刷新后的落盘结果）；
//   3. 分组默认思考强度在卡片里保存、刷新后回读、清除后回落（OpenAI Chat
//      上游，不需要上游真的支持 reasoning）。

const ADMIN = 'Bearer e2e-admin-key';

let baseURL;
let closeApp;

test.beforeAll(async () => {
  const instance = await startE2EApp();
  baseURL = instance.baseURL;
  closeApp = instance.close;
  // 先扫一次本地假上游，让新增弹窗有 catalog 候选（demo-model /
  // new-upstream-model）。走真实扫描接口，不走 UI 扫描按钮：扫描路径本身
  // 已由 management-flow.spec.js 覆盖，这里只关心条目身份。
  // /api 的写操作强制 application/json（CSRF 收口），少这个头会被 403。
  const res = await fetch(`${baseURL}/api/catalog/scan`, {
    method: 'POST',
    headers: { Authorization: ADMIN, 'Content-Type': 'application/json' },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  const demo = (body.providers || []).find((p) => p.provider_id === 'demo');
  expect(demo?.ok).toBe(true);
  expect(demo.models).toEqual(['demo-model', 'new-upstream-model']);
});

test.afterAll(async () => {
  await closeApp?.();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('llgw_admin_api_key', 'e2e-admin-key');
  });
});

// 页面内发管理接口请求：与 UI 同源、同一套 admin key，结果直接给断言用。
// 用绝对 baseURL：evaluate 里没有文档基准，相对路径会在页面导航前直接抛错。
async function adminFetch(page, path, init = {}) {
  return page.evaluate(async ({ path, init, origin }) => {
    const res = await fetch(origin + path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer e2e-admin-key',
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }, { path, init, origin: baseURL });
}

function modelCard(page, model) {
  return page.locator('.model-card').filter({
    has: page.locator('.model-name', { hasText: new RegExp(`^${model}$`) }),
  });
}

// 同一站点两行只靠 upstream 区分，行内 code 是上游模型名。
function routeRow(page, card, upstream) {
  return card.locator('.provider-row').filter({
    has: page.locator('code', { hasText: upstream }),
  });
}

async function dismissToasts(page) {
  const closers = page.locator('.toast-close');
  const count = await closers.count();
  for (let i = 0; i < count; i += 1) {
    await closers.nth(i).click().catch(() => {});
  }
}

async function openRoutes(page) {
  await page.getByRole('button', { name: 'Models / Routing' }).click();
  await expect(page.getByRole('heading', { name: 'Models / Routing' })).toBeVisible();
}

async function expandModel(page, model) {
  const card = modelCard(page, model);
  await expect(card).toHaveCount(1);
  if (await card.locator('.route-details').isVisible().catch(() => false)) return card;
  await card.locator('.model-name').click();
  await expect(card.locator('.route-details')).toBeVisible();
  return card;
}

test('新增弹窗里同一 provider 勾两个上游模型，生成两条独立路由行', async ({ page }) => {
  await page.goto(baseURL);
  await openRoutes(page);

  await page.getByRole('button', { name: '新增模型' }).click();
  const dialog = page.locator('.create-model-card');
  await expect(dialog).toBeVisible();
  // 用 id 而不是 getByLabel：同一弹窗里「同网关模型 ID」勾选项的标签也含
  // 「模型 ID」，按可访问名会命中两个元素。
  await dialog.locator('#create-model-id').fill('dual-model');

  // 只有一个站点，默认展开；catalog 里两个上游各一个勾选框。
  const demoPick = dialog.getByRole('checkbox', { name: 'demo-model', exact: true });
  const newPick = dialog.getByRole('checkbox', { name: 'new-upstream-model', exact: true });
  await expect(demoPick).toBeVisible();
  await expect(newPick).toBeVisible();
  await demoPick.check();
  await newPick.check();
  await expect(demoPick).toBeChecked();
  await expect(newPick).toBeChecked();
  await expect(dialog.getByText('2 已选')).toBeVisible();
  await expect(dialog.getByText('将创建并挂载 2 条路由')).toBeVisible();
  // 同网关模型 ID 那条没有被勾：两条都必须是真实的上游映射。
  await expect(dialog.getByRole('checkbox', { name: /同网关模型 ID/ })).not.toBeChecked();

  await dialog.getByRole('button', { name: '创建路由' }).click();
  await expect(dialog).toBeHidden();

  const card = await expandModel(page, 'dual-model');
  const rows = card.locator('.provider-row');
  await expect(rows).toHaveCount(2);
  // 两条都指向 demo，但上游模型不同：身份、优先级、启用态都是独立的。
  await expect(routeRow(page, card, 'demo-model')).toHaveCount(1);
  await expect(routeRow(page, card, 'new-upstream-model')).toHaveCount(1);
  await expect(card.locator('.priority')).toHaveText(['P1', 'P2']);
  await expect(routeRow(page, card, 'demo-model').locator('.badge').first()).toHaveText('启用');
  await expect(routeRow(page, card, 'new-upstream-model').locator('.badge').first()).toHaveText('启用');
  // 收起态胶囊也要能区分同站点两个上游。
  await expect(card.locator('.model-pill-upstream')).toHaveText(['→demo-model', '→new-upstream-model']);

  const routes = await adminFetch(page, '/api/routes');
  expect(routes.status).toBe(200);
  expect(routes.body['dual-model']).toEqual([
    { provider_id: 'demo', priority: 1, enabled: true, upstream_model: 'demo-model', weight: 1 },
    { provider_id: 'demo', priority: 2, enabled: true, upstream_model: 'new-upstream-model', weight: 1 },
  ]);
});

test('禁用/移除一行只改目标行，刷新后另一行原样保留', async ({ page }) => {
  await page.goto(baseURL);
  const seeded = await adminFetch(page, '/api/routes/dual-switch', {
    method: 'PUT',
    body: JSON.stringify([
      { provider_id: 'demo', upstream_model: 'demo-model', priority: 1, enabled: true },
      { provider_id: 'demo', upstream_model: 'new-upstream-model', priority: 2, enabled: true },
    ]),
  });
  expect(seeded.status).toBe(200);
  await openRoutes(page);

  let card = await expandModel(page, 'dual-switch');
  await expect(card.locator('.provider-row')).toHaveCount(2);

  // 只禁用第二行（demo -> new-upstream-model）。
  const second = routeRow(page, card, 'new-upstream-model');
  await dismissToasts(page);
  await second.locator('summary').click();
  await second.getByRole('button', { name: '禁用', exact: true }).click();
  await expect(second.locator('.badge').first()).toHaveText('禁用');
  await expect(routeRow(page, card, 'demo-model').locator('.badge').first()).toHaveText('启用');

  let routes = await adminFetch(page, '/api/routes');
  expect(routes.body['dual-switch']).toEqual([
    { provider_id: 'demo', priority: 1, enabled: true, upstream_model: 'demo-model', weight: 1 },
    { provider_id: 'demo', priority: 2, enabled: false, upstream_model: 'new-upstream-model', weight: 1 },
  ]);

  // 刷新后仍是两行：一行启用、一行禁用，说明落盘与回读都按身份保留。
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Models / Routing' })).toBeVisible();
  card = await expandModel(page, 'dual-switch');
  await expect(card.locator('.provider-row')).toHaveCount(2);
  await expect(routeRow(page, card, 'demo-model').locator('.badge').first()).toHaveText('启用');
  await expect(routeRow(page, card, 'new-upstream-model').locator('.badge').first()).toHaveText('禁用');

  // 再移除被禁用的那一行，剩下的第一行必须完整（启用、P1、上游仍是 demo-model）。
  await dismissToasts(page);
  const disabledRow = routeRow(page, card, 'new-upstream-model');
  await disabledRow.locator('summary').click();
  await disabledRow.getByRole('button', { name: '移除', exact: true }).click();
  await expect(routeRow(page, card, 'new-upstream-model')).toHaveCount(0);
  const kept = routeRow(page, card, 'demo-model');
  await expect(kept).toHaveCount(1);
  await expect(kept.locator('.badge').first()).toHaveText('启用');
  await expect(kept.locator('.priority')).toHaveText('P1');

  routes = await adminFetch(page, '/api/routes');
  expect(routes.body['dual-switch']).toEqual([
    { provider_id: 'demo', priority: 1, enabled: true, upstream_model: 'demo-model', weight: 1 },
  ]);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Models / Routing' })).toBeVisible();
  card = await expandModel(page, 'dual-switch');
  await expect(card.locator('.provider-row')).toHaveCount(1);
  await expect(routeRow(page, card, 'demo-model').locator('.badge').first()).toHaveText('启用');
});

test('分组默认思考强度在卡片里保存、刷新后回读、清除后回落', async ({ page }) => {
  await page.goto(baseURL);
  const seeded = await adminFetch(page, '/api/routes/dual-defaults', {
    method: 'PUT',
    body: JSON.stringify([
      { provider_id: 'demo', upstream_model: 'demo-model', priority: 1, enabled: true },
    ]),
  });
  expect(seeded.status).toBe(200);
  await openRoutes(page);

  let card = await expandModel(page, 'dual-defaults');
  const defaultsSelect = card.locator('.route-defaults-select');
  // 服务端支持该接口时才渲染控件；初始没有默认值。
  await expect(defaultsSelect).toBeVisible();
  await expect(defaultsSelect).toHaveValue('');

  await defaultsSelect.selectOption('high');
  await expect(defaultsSelect).toHaveValue('high');
  await expect.poll(async () => {
    const res = await adminFetch(page, '/api/routes/dual-defaults/defaults');
    return res.body?.reasoning_effort ?? null;
  }).toBe('high');

  // 刷新后从服务端回读，而不是靠组件内残留状态。
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Models / Routing' })).toBeVisible();
  card = await expandModel(page, 'dual-defaults');
  await expect(card.locator('.route-defaults-select')).toHaveValue('high');

  // 清除（选「不设置」）后服务端应回到 null，而不是留下空对象。
  await card.locator('.route-defaults-select').selectOption('');
  await expect(card.locator('.route-defaults-select')).toHaveValue('');
  await expect.poll(async () => {
    const res = await adminFetch(page, '/api/routes/dual-defaults/defaults');
    return res.body?.reasoning_effort ?? null;
  }).toBeNull();
});

// 保存到服务端只是第一步：默认值必须真的出现在发往 OpenAI Chat 上游的请求体里。
// 用一个测试内启动的回声上游验证这一点（它不实现 reasoning，只回显收到的 body），
// 所以「上游是否支持 reasoning」不构成前置条件。
test('默认思考强度真的注入到 OpenAI Chat 上游请求体，清除后不再注入', async ({ page }) => {
  const seen = [];
  const echo = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      seen.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl-echo',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body?.model || 'echo-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ECHO OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  const echoPort = await new Promise((resolve, reject) => {
    echo.once('error', reject);
    echo.listen(0, '127.0.0.1', () => resolve(echo.address().port));
  });

  try {
    // 先落到页面上：page.evaluate 里的 fetch 需要一个同源文档，about:blank
    // 下的请求会被浏览器直接拒绝（Failed to fetch）。
    await page.goto(baseURL);
    // provider 只登记在本次 e2e 的临时配置里，测试结束随临时目录一起丢弃。
    const created = await adminFetch(page, '/api/providers', {
      method: 'POST',
      body: JSON.stringify({
        id: 'echo',
        name: 'Echo Provider',
        type: 'openai-chat',
        base_url: `http://127.0.0.1:${echoPort}/v1`,
        api_key: 'echo-key',
        enabled: true,
      }),
    });
    expect(created.status).toBe(201);
    const routed = await adminFetch(page, '/api/routes/echo-model', {
      method: 'PUT',
      body: JSON.stringify([{ provider_id: 'echo', priority: 1, enabled: true }]),
    });
    expect(routed.status).toBe(200);

    // 从总览切到路由页：RoutesPage 挂载时重新拉 provider/routes，能看到刚建的条目。
    await openRoutes(page);
    const card = await expandModel(page, 'echo-model');
    await card.locator('.route-defaults-select').selectOption('high');
    await expect(card.locator('.route-defaults-select')).toHaveValue('high');

    // /v1 走本地推理 key（与 /api 的 admin key 是两套）。
    const callUpstream = () => page.evaluate(async (origin) => {
      const res = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-local-key' },
        body: JSON.stringify({ model: 'echo-model', messages: [{ role: 'user', content: 'hi' }] }),
      });
      return { status: res.status, body: await res.json() };
    }, baseURL);

    const first = await callUpstream();
    expect(first.status).toBe(200);
    expect(first.body.choices?.[0]?.message?.content).toBe('ECHO OK');
    expect(seen).toHaveLength(1);
    expect(seen[0].model).toBe('echo-model');
    expect(seen[0].reasoning_effort).toBe('high');

    // 清除默认值后再打一次：默认值不能被残留的旧配置继续注入。
    await card.locator('.route-defaults-select').selectOption('');
    await expect(card.locator('.route-defaults-select')).toHaveValue('');
    const cleared = await callUpstream();
    expect(cleared.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toHaveProperty('reasoning_effort');
  } finally {
    echo.closeAllConnections?.();
    await new Promise((resolve) => echo.close(resolve));
  }
});
