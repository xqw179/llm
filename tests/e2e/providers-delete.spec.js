import { expect, test } from '@playwright/test';
import { startE2EApp } from './start-app.mjs';

// 每个用例使用独立临时配置；三个条目同站点，确保勾选单个协议不会误删整站。
const headers = { Authorization: 'Bearer e2e-admin-key' };
let app;

test.beforeEach(async ({ page, request }) => {
  app = await startE2EApp();
  for (const [id, type] of [['batch-a', 'openai-chat'], ['batch-b', 'openai-responses']]) {
    const res = await request.post(`${app.baseURL}/api/providers/demo/duplicate`, { headers, data: { id, type } });
    expect(res.status()).toBe(201);
  }
  await page.addInitScript(() => localStorage.setItem('llgw_admin_api_key', 'e2e-admin-key'));
  await page.goto(`${app.baseURL}/#providers`);
  await expect(page.getByText('显示 3 / 3', { exact: true })).toBeVisible();
});

test.afterEach(async () => { await app?.close(); });

const item = (page, id) => page.getByRole('checkbox', { name: `选择 provider ${id}`, exact: true });
const all = (page) => page.getByRole('checkbox', { name: '全选当前筛选结果' });
const bulk = (page) => page.getByRole('button', { name: '批量删除', exact: true });
const confirm = (page) => page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true });

async function readConfig(request, name) {
  const res = await request.get(`${app.baseURL}/api/${name}`, { headers });
  expect(res.status()).toBe(200);
  return res.json();
}

test('Providers 删除：跨视图多选，取消无请求，确认一次只删除所选并清理路由', async ({ page, request }) => {
  for (const [model, ids] of [['exclusive', ['batch-a', 'batch-b']], ['shared', ['batch-b', 'demo']]]) {
    const res = await request.put(`${app.baseURL}/api/routes/${model}`, {
      headers, data: ids.map((provider_id) => ({ provider_id })),
    });
    expect(res.status()).toBe(200);
  }
  const deleted = [];
  page.on('request', (req) => {
    if (req.method() === 'DELETE') deleted.push(new URL(req.url()).pathname);
  });
  await expect(bulk(page)).toBeDisabled();
  await page.getByTitle('展开协议明细').click();
  await item(page, 'batch-a').check();
  await expect(all(page)).toHaveJSProperty('indeterminate', true);
  await expect(page.getByRole('checkbox', { name: /选择站点/ })).toHaveJSProperty('indeterminate', true);
  await page.getByTitle('列表展示方式').selectOption('none');
  await expect(item(page, 'batch-a')).toBeChecked();
  await item(page, 'batch-b').check();
  await page.getByTitle('列表展示方式').selectOption('type');
  await expect(item(page, 'batch-b')).toBeChecked();
  await expect(item(page, 'demo')).not.toBeChecked();
  await bulk(page).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('listitem')).toHaveText(['batch-a', 'batch-b']);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('已选 2 个', { exact: true })).toBeVisible();
  expect(deleted).toEqual([]);
  expect(await readConfig(request, 'providers')).toHaveLength(3);

  await bulk(page).click();
  await confirm(page).click();
  await expect(page.getByText('显示 1 / 1', { exact: true })).toBeVisible();
  await expect(bulk(page)).toBeDisabled();
  expect(deleted).toEqual(['/api/providers/batch-a', '/api/providers/batch-b']);
  expect((await readConfig(request, 'providers')).map((p) => p.id)).toEqual(['demo']);
  const routes = await readConfig(request, 'routes');
  expect(routes.exclusive).toBeUndefined();
  expect(routes.shared.map((r) => r.provider_id)).toEqual(['demo']);
  expect(routes['demo-model'].map((r) => r.provider_id)).toEqual(['demo']);
});

test('Providers 删除：搜索和状态筛选重置选择，全选只删除当前匹配项', async ({ page, request }) => {
  await page.getByRole('checkbox', { name: /选择站点/ }).check();
  await expect(all(page)).toBeChecked();
  await page.getByTitle('筛选 provider 状态').selectOption('disabled');
  await expect(all(page)).toBeDisabled();
  await page.getByTitle('筛选 provider 状态').selectOption('all');
  await expect(bulk(page)).toBeDisabled();
  await all(page).check();
  await page.getByLabel('搜索 provider').fill('batch-');
  await expect(bulk(page)).toBeDisabled();
  await expect(page.getByText('显示 2 / 3', { exact: true })).toBeVisible();
  await all(page).check();
  await expect(page.getByText('已选 2 个', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '清空选择' }).click();
  await expect(bulk(page)).toBeDisabled();
  await all(page).check();
  await bulk(page).click();
  await expect(page.getByRole('alertdialog').getByRole('listitem')).toHaveText(['batch-a', 'batch-b']);
  await confirm(page).click();
  await expect(page.getByText('显示 0 / 1', { exact: true })).toBeVisible();
  expect((await readConfig(request, 'providers')).map((p) => p.id)).toEqual(['demo']);
});

test('Providers 删除：部分失败继续处理，只保留失败项供重试', async ({ page, request }) => {
  await page.getByTitle('列表展示方式').selectOption('none');
  await page.getByLabel('搜索 provider').fill('batch-');
  await all(page).check();
  await page.route('**/api/providers/batch-a', (route) => route.fulfill({
    status: 503, json: { error: { message: '模拟写入失败' } },
  }), { times: 1 });
  await bulk(page).click();
  await confirm(page).click();
  await expect(page.locator('.toast.err')).toContainText('已删除 1 个，失败 1 个：batch-a（模拟写入失败）');
  await expect(item(page, 'batch-a')).toBeChecked();
  await expect(item(page, 'batch-b')).toHaveCount(0);
  await bulk(page).click();
  await expect(page.getByRole('alertdialog').getByRole('listitem')).toHaveText(['batch-a']);
  await confirm(page).click();
  await expect(page.getByText('显示 0 / 1', { exact: true })).toBeVisible();
  expect((await readConfig(request, 'providers')).map((p) => p.id)).toEqual(['demo']);
});

test('Providers 删除：原更多菜单只删除本条，不带上已勾选的其他条目', async ({ page, request }) => {
  await page.getByTitle('展开协议明细').click();
  await item(page, 'demo').check();
  await page.getByLabel('打开 batch-a 的更多操作').click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('alertdialog').getByRole('listitem')).toHaveText(['batch-a']);
  await confirm(page).click();
  await expect(page.getByText('显示 2 / 2', { exact: true })).toBeVisible();
  await expect(page.getByText('已选 1 个', { exact: true })).toBeVisible();
  expect((await readConfig(request, 'providers')).map((p) => p.id)).toEqual(['demo', 'batch-b']);
});
