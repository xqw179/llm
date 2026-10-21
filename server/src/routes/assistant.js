import express from 'express';
import { TASK_TEMPLATES } from '../core/assistant.js';

// 网关助手的管理面。任务很慢（CLI 启动 + 模型推理通常 5–60 秒），
// 所以和指纹检测一样做成"入队 + 轮询"。
export function createAssistantRouter(app) {
  const router = express.Router();
  const runner = app.assistant;

  function guard(handler) {
    return (req, res, next) => {
      Promise.resolve().then(() => handler(req, res, next)).catch(next);
    };
  }

  router.get('/assistant', (req, res) => {
    res.json({
      enabled: app.cfg.gateway.assistant_enabled !== false,
      status: runner.status(),
      tasks: runner.tasks(),
      templates: Object.entries(TASK_TEMPLATES).map(([id, t]) => ({
        id, label: t.label, description: t.description,
      })),
    });
  });

  // 可选模型清单。CLI 的 --list-models 要 5 秒，runner 内部有 10 分钟缓存，
  // 所以这个接口通常在第一次之后就是瞬回。
  router.get('/assistant/models', guard(async (req, res) => {
    if (runner.status().available === false) {
      return res.json({ models: [], available: false });
    }
    const models = await runner.models();
    res.json({ models, available: true });
  }));

  router.post('/assistant/run', guard(async (req, res) => {
    if (app.cfg.gateway.assistant_enabled === false) {
      return res.status(409).json({
        error: { type: 'assistant_disabled', message: '网关助手已关闭（gateway.assistant_enabled = false）' },
      });
    }
    const body = req.body || {};
    const template = typeof body.template === 'string' ? body.template : '';
    if (!TASK_TEMPLATES[template]) {
      return res.status(400).json({
        error: { type: 'invalid_template', message: `template 必须是 ${Object.keys(TASK_TEMPLATES).join(' / ')} 之一` },
      });
    }
    if (runner.status().available === false) {
      return res.status(503).json({
        error: { type: 'cli_unavailable', message: '未找到 cmd CLI，请先安装 command-code（npm i -g command-code）' },
      });
    }
    const task = await runner.run({ template, model: body.model });
    app.logs.add({ type: 'assistant_task', final_status: 200, template, task_id: task.id });
    res.json({ task });
  }));

  router.post('/assistant/tasks/:id/cancel', (req, res) => {
    if (!runner.cancel(String(req.params.id || ''))) {
      return res.status(409).json({ error: { type: 'not_cancellable', message: '该任务不在运行或排队中' } });
    }
    res.json({ ok: true });
  });

  router.delete('/assistant/tasks', (req, res) => {
    runner.clear();
    res.json({ ok: true });
  });

  return router;
}
