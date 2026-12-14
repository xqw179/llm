import { expect, test } from '@playwright/test';
import { startE2EApp } from './start-app.mjs';

let baseURL;
let closeApp;

test.beforeAll(async () => {
  const instance = await startE2EApp();
  baseURL = instance.baseURL;
  closeApp = instance.close;
});

test.afterAll(async () => {
  await closeApp?.();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('llgw_admin_api_key', 'e2e-admin-key');
  });
});

test('查看 provider、扫描模型、配置路由并完成测试请求', async ({ page }) => {
  await page.goto(baseURL);
  await expect(page.getByRole('heading', { name: '首页总览' })).toBeVisible();
  await page.getByText('模型目录与路由配置', { exact: true }).click();
  await expect(page.locator('.overview-section-title').first()).toContainText('已注册路由模型');
  await expect(page.getByText('路由策略：')).toBeVisible();
  await expect(page.getByLabel('路由策略')).toHaveValue('priority');
  await page.getByLabel('路由策略').selectOption('adaptive:latency');
  await expect(page.getByLabel('路由策略')).toHaveValue('adaptive:latency');
  await page.getByLabel('自动扫描周期').selectOption('15');
  await page.getByRole('checkbox', { name: '自动扫描' }).check();
  await expect(page.getByText(/下次扫描/)).toBeVisible();

  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Providers' })).toBeVisible();
  await expect(page.getByText('Demo Provider')).toBeVisible();
  await expect(page.getByText('显示 1 / 1')).toBeVisible();

  await page.getByRole('button', { name: 'Models / Routing' }).click();
  await expect(page.getByRole('heading', { name: 'Models / Routing' })).toBeVisible();
  await expect(page.locator('.model-name', { hasText: 'demo-model' })).toBeVisible();
  await page.locator('.model-name', { hasText: 'demo-model' }).click();
  const limitInput = page.locator('.model-card', { hasText: 'demo-model' }).locator('.route-limit-input');
  await limitInput.fill('2');
  await limitInput.press('Enter');
  await expect(limitInput).toHaveValue('2');

  await page.getByRole('button', { name: /扫描全部站点|重新扫描/ }).click();
  await expect(page.getByText('demo · 2 个')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Models / Routing' }).click();
  await expect(page.getByText('demo · 2 个')).toBeVisible();
  const newModel = page.locator('code.model-chip', { hasText: 'new-upstream-model' });
  await expect(newModel).toBeVisible();
  await newModel.click();
  await expect(page.locator('.confirm-card')).toBeVisible();
  await page.locator('.confirm-card').getByRole('button', { name: '创建' }).click();
  await expect(page.locator('.model-name', { hasText: 'new-upstream-model' })).toBeVisible();

  await page.getByRole('button', { name: '测试控制台' }).click();
  await expect(page.getByRole('heading', { name: '测试控制台' })).toBeVisible();
  await page.locator('.test-form-card select').first().selectOption('demo-model');
  await page.getByRole('button', { name: '发送测试请求' }).click();
  await expect(page.getByText('请求成功')).toBeVisible();
  await expect(page.locator('.test-result-card')).toContainText('E2E OK');

  await page.getByRole('button', { name: '首页总览' }).click();
  await page.getByText('模型目录与路由配置', { exact: true }).click();
  await expect(page.locator('.overview-model-group').last()).toContainText('demo-model');
  await page.locator('.routing-details > summary').click();
  await expect(page.locator('.routing-preview-row', { hasText: 'demo-model' })).toContainText('当前首选');
    const demoPreview = page.locator('.routing-preview-row', { hasText: 'demo-model' });
    await expect(demoPreview.getByText('候选 Provider')).toBeVisible();
    await expect(demoPreview.locator('.routing-preview-candidate', { hasText: 'Demo Provider' })).toContainText('安全');
    await expect(demoPreview.locator('.routing-preview-candidate', { hasText: 'Demo Provider' })).toContainText('样本');
});
