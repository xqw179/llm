import express from 'express';
import {
  chatRequestToCanonical,
  responsesRequestToCanonical,
  messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';

export function createV1Router(app) {
  const router = express.Router();

  router.post('/chat/completions', async (req, res) => {
    const canonical = chatRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'chat', canonical, req, res });
  });

  router.post('/responses', async (req, res) => {
    const canonical = responsesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'responses', canonical, req, res });
  });

  router.post('/messages', async (req, res) => {
    const canonical = messagesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'messages', canonical, req, res });
  });

  // 聚合展示所有 routes 里出现过的模型 ID（不代表全部可用，只是已注册）
  router.get('/models', (req, res) => {
    const ids = Object.keys(app.cfg.routes);
    res.json({
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model' })),
    });
  });

  return router;
}
