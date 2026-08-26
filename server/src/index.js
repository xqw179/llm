import { createApp } from './app.js';

const app = createApp();
const { host, port } = app.cfg.gateway;

// 控制台输出统一用英文：Windows PowerShell 5.1 默认代码页多为 936(GBK)，
// Node 按 UTF-8 写 stdout 会被该代码页错误解码成乱码；英文在任何代码页下都安全。
app.listen(port, host, () => {
  console.log(`[local-llm-gateway] listening on http://${host}:${port}`);
  console.log(`  OpenAI Chat:      http://${host}:${port}/v1/chat/completions`);
  console.log(`  OpenAI Responses: http://${host}:${port}/v1/responses`);
  console.log(`  Anthropic:        http://${host}:${port}/v1/messages`);
  console.log(`  Admin panel:      http://${host}:${port}/`);
  if (!app.cfg.gateway.local_api_key) {
    console.warn('[warn] gateway.local_api_key is empty: any process that can reach this port can call/modify config. Only use this on a trusted single-user machine.');
  }
});
