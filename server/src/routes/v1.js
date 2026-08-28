import express from 'express';
import {
  chatRequestToCanonical,
  responsesRequestToCanonical,
  messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';

export function createV1Router(app) {
  const router = express.Router();

  // Express 4 不处理被 reject 的 Promise：async handler 里抛出的错误不会走到
  // app.js 的兜底错误中间件，而是变成 unhandledRejection，响应永远不写，
  // 客户端一直挂到自己超时。所以每个入口都必须自己兜住。
  function guard(handler) {
    return async (req, res) => {
      try {
        await handler(req, res);
      } catch (err) {
        console.error('[v1] 未捕获异常', err);
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        res.status(500).json({
          error: { type: 'internal_error', message: '网关内部错误，请查看服务端日志' },
        });
      }
    };
  }

  router.post('/chat/completions', guard(async (req, res) => {
    const canonical = chatRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'chat', canonical, req, res });
  }));

  router.post('/responses', guard(async (req, res) => {
    const canonical = responsesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'responses', canonical, req, res });
  }));

  router.post('/messages', guard(async (req, res) => {
    const canonical = messagesRequestToCanonical(req.body);
    await handleCanonicalRequest({ app, clientKind: 'messages', canonical, req, res });
  }));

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
