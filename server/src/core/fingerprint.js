// 模型指纹检测（lm.ikale.io 的 FPD）：让模型凭第一反应写几百个 1–355 的整数，
// 用数字分布指纹反查接口背后真正是哪个模型。
//
// 为什么要接进网关：中转站/第三方 API 声称提供某个模型、实际接入另一个模型是
// 常态，而网关的 routes 恰恰是"声明"与"真实"最容易脱节的地方。检测跑在网关
// 自己身上，用的就是网关真实转发的那条链路（含 sidecar、代理、故障转移），
// 比在外部拿 base_url + key 手搓一份配置更接近线上实况。
//
// 实现方式：FPD 只发布 CLI（npm 包 lmfpd 没有可编程导出，检测逻辑与 17MB
// 参考库都封在 bin/fpd.js 里），因此这里以子进程方式调用它，读它的 --json
// stdout。定点检测某个 provider 靠的是 FPD 会保留 base URL 的路径再追加端点
// 这一行为：把 base URL 设成 /v1/pin/<providerId>（同站点多上游时再带
// /u/<upstream_model>），请求就会落到只走那条上游的定点入口上（见 routes/v1.js）。
// 上游模型必须走路径段而非 query —— lmfpd 会拒绝带 query 的 base URL。
//
// 一次检测要几分钟（3 个样本 × 每样本 ~300 个整数），所以对外是"入队 + 轮询"
// 而不是同步返回：run() 立刻回记录，调用方轮询 runs() 看状态，或 await waitFor()。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

const require = createRequire(path.join(ROOT, 'package.json'));

export const DEFAULT_RUNS_DIR = path.join(ROOT, 'logs', 'fingerprint');
export const DEFAULT_INDEX_PATH = path.join(ROOT, 'logs', 'fingerprint-runs.json');
const MAX_RUNS = 200;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
// 单次检测的硬上限。上游慢时一轮可以到几分钟，但不能让子进程永久占住队列。
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

// provider 类型 -> FPD 的 --api 取值。拿 chat 协议去敲 anthropic 上游只会以
// 奇怪错误收场，和测试控制台的 KIND_BY_TYPE 是同一套对齐逻辑。
const API_BY_TYPE = {
  'openai-chat': 'cc',
  'openai-responses': 'responses',
  'anthropic-messages': 'message',
};

// 解析 lmfpd 入口。optionalDependencies 没装上（或装失败）时返回 null，
// 由调用方转成一条明确的"未安装"提示，而不是让 spawn 抛 ENOENT。
export function resolveFpdEntry() {
  try {
    return require.resolve('lmfpd/bin/fpd.js');
  } catch {
    return null;
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 只从 FPD 报告里提取面板要用的字段。报告本身（含原始整数样本）单独存一份，
// 便于离线重算；索引里只放摘要，避免每次列表都把几百 KB 的报告读进内存。
export function summarizeReport(report) {
  const rounds = Array.isArray(report?.rounds) ? report.rounds : [];
  let analysis = null;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    if (rounds[i]?.analysis) { analysis = rounds[i].analysis; break; }
  }
  const tokenizer = report?.tokenizer?.verdict || null;
  const candidates = (analysis?.results || []).slice(0, 5).map((c) => ({
    model: c.display_name || c.model || '',
    family: c.family_name || c.family || '',
    score: Number.isFinite(c.score) ? c.score : null,
    probability: Number.isFinite(c.probability) ? c.probability : null,
  }));
  return {
    rounds_completed: Number(report?.completed_rounds) || 0,
    rounds_scored: Number(report?.scored_rounds) || 0,
    cancelled: report?.cancelled === true,
    prediction: analysis?.prediction_name || null,
    family: analysis?.family_prediction_name || null,
    probability: Number.isFinite(analysis?.probability) ? analysis.probability : null,
    probability_status: analysis?.probability_status || null,
    ranking_score: Number.isFinite(analysis?.ranking_score) ? analysis.ranking_score : null,
    evidence_label: analysis?.evidence?.label || null,
    evidence_reason: analysis?.evidence?.reason || null,
    candidates,
    tokenizer: tokenizer ? {
      id: tokenizer.top?.id || null,
      confidence: Number.isFinite(tokenizer.confidence) ? tokenizer.confidence : null,
      expected: tokenizer.claim?.expected || null,
      vendor: tokenizer.claim?.vendor || null,
      status: tokenizer.claim?.status || null,
    } : null,
  };
}

function loadIndex(indexPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const runs = Array.isArray(raw?.runs) ? raw.runs : [];
    return runs.filter((r) => r && typeof r.id === 'string');
  } catch {
    return [];
  }
}

function saveIndex(runs, indexPath) {
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, runs }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, indexPath);
}

/**
 * 创建一个串行执行的指纹检测器。
 *
 * 检测很贵（一轮 3 个请求，每个要模型现写 ~300 个整数），且多个并发检测会
 * 互相抢上游配额、把结果搅浑，所以队列强制一次只跑一个；后来的排队等待。
 *
 * resolveTarget 由调用方注入（网关侧读 cfg），接收 { model, providerId, upstreamModel }
 * 并返回 { baseUrl, apiKey, kind, upstreamModel }；返回 null 表示该目标无法检测。
 *
 * 检测身份是「站点 + 上游模型」：同一站点可以挂多个 upstream_model，运行记录
 * 必须写清钉的是哪一条，否则事后无法判断这份指纹对应哪条链路。
 */
export function createFingerprintRunner({
  runsDir = DEFAULT_RUNS_DIR,
  indexPath = DEFAULT_INDEX_PATH,
  resolveTarget,
  spawnFn = spawn,
  nodePath = process.execPath,
  fpdEntry = resolveFpdEntry(),
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRuns = MAX_RUNS,
} = {}) {
  if (typeof resolveTarget !== 'function') throw new TypeError('resolveTarget is required');

  let runs = loadIndex(indexPath);
  const queue = [];
  const waiters = new Map(); // run id -> [resolve]
  let current = null; // { id, model, provider_id, started_at, child, pid }

  function reportPath(id) {
    return path.join(runsDir, `${id}.json`);
  }

  function persist(record) {
    runs = [record, ...runs.filter((r) => r.id !== record.id)].slice(0, maxRuns);
    saveIndex(runs, indexPath);
  }

  function readReport(id) {
    try {
      return JSON.parse(fs.readFileSync(reportPath(id), 'utf8'));
    } catch {
      return null;
    }
  }

  // 统一收尾：落盘、唤醒等待者。所有终态都必须经过这里，否则 waitFor 会悬挂。
  function finish(id, patch) {
    const idx = runs.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const next = { ...runs[idx], ...patch, finished_at: new Date(now()).toISOString() };
    persist(next);
    const pending = waiters.get(id);
    if (pending) {
      waiters.delete(id);
      for (const resolve of pending) resolve(next);
    }
    return next;
  }

  // 子进程退出后统一收尾：解析报告、落盘摘要、清掉 current 并触发下一个。
  function execute(record, target, options) {
    return new Promise((resolve) => {
      // CLI 自己不会建 --output 的父目录，路径不存在时它直接以写文件失败告终，
      // 而失败原因会被埋在 stderr 里难以归因。这里先建好目录。
      try {
        fs.mkdirSync(runsDir, { recursive: true });
      } catch (err) {
        resolve(finish(record.id, { status: 'failed', error: `无法创建检测记录目录：${err.message}` }));
        return;
      }

      const args = [
        fpdEntry,
        '-b', target.baseUrl,
        '-k', target.apiKey,
        '-m', record.model,
        '-a', target.kind,
        '-n', String(options.rounds),
        '--count', String(options.count),
        '--timeout', String(options.timeoutSeconds),
        '--output', reportPath(record.id),
        '--json',
        '--no-update-check',
      ];
      if (options.tokenizer) args.push('--tokenizer');

      let child;
      try {
        child = spawnFn(nodePath, args, {
          cwd: ROOT,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          // 检测请求打的是网关自己的回环地址，绝不能被系统代理截走。
          env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' },
        });
      } catch (err) {
        resolve(finish(record.id, { status: 'failed', error: `无法启动检测进程：${err.message}` }));
        return;
      }

      current = { ...current, child, pid: child.pid || null };
      const idx = runs.findIndex((r) => r.id === record.id);
      if (idx !== -1) persist({ ...runs[idx], status: 'running', started_at: new Date(now()).toISOString(), pid: child.pid || null });

      let stdout = '';
      let stderr = '';
      let settled = false;
      // stdout 是 --json 的机器可读结果；上限保护：异常上游/CLI 失控时不无界吃内存。
      const MAX_STDOUT = 8 * 1024 * 1024;
      child.stdout?.on('data', (chunk) => {
        if (stdout.length < MAX_STDOUT) stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        resolve(finish(record.id, {
          status: 'failed',
          error: `检测超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已终止`,
        }));
      }, timeoutMs);
      timer.unref?.();

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(finish(record.id, { status: 'failed', error: `检测进程异常：${err.message}` }));
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        // 取消：进程是被我们主动杀的，报告可能已部分落盘，标成 cancelled 而不是 failed。
        if (record.cancelRequested) {
          const partial = readReport(record.id);
          resolve(finish(record.id, {
            status: 'cancelled',
            ...(partial ? { summary: summarizeReport(partial) } : {}),
          }));
          return;
        }

        let report = null;
        try {
          report = JSON.parse(stdout);
        } catch {
          report = readReport(record.id);
        }

        if (!report) {
          const lastLine = stderr.trim().split('\n').filter(Boolean).pop();
          resolve(finish(record.id, {
            status: 'failed',
            error: (lastLine || `检测进程退出（code=${code}）`).slice(0, 500),
          }));
          return;
        }

        // FPD 报告里已含凭据剥离（文档明确保证），这里再存一份纯报告供离线重算。
        try {
          fs.mkdirSync(runsDir, { recursive: true });
          fs.writeFileSync(reportPath(record.id), JSON.stringify(report, null, 2) + '\n', 'utf8');
        } catch { /* 报告写失败不影响摘要 */ }

        const summary = summarizeReport(report);
        const noValid = summary.rounds_scored === 0;
        resolve(finish(record.id, {
          status: noValid ? 'failed' : 'done',
          ...(noValid ? { error: '所有轮次都没有产出可评分的有效样本' } : {}),
          summary,
        }));
      });
    });
  }

  function drain() {
    if (current || queue.length === 0) return;
    const { record, target, options } = queue.shift();
    // record 必须挂进 current：execute 里 persist({...}) 会用新对象替换索引里的
    // 同 id 记录，之后再改 runs[idx] 就改不到 execute 手上那个对象了。取消标记
    // 只有落在同一个引用上，close 处理器才看得见。
    current = {
      id: record.id, model: record.model, provider_id: record.provider_id,
      upstream_model: record.upstream_model, started_at: record.started_at,
      child: null, pid: null, record,
    };
    execute(record, target, options).then(() => {
      current = null;
      drain();
    }, (err) => {
      current = null;
      finish(record.id, { status: 'failed', error: String(err?.message || err) });
      drain();
    });
  }

  return {
    runs: () => runs.slice(),
    get: (id) => runs.find((r) => r.id === id) || null,
    report: (id) => readReport(id),

    status() {
      return {
        available: Boolean(fpdEntry),
        running: current ? {
          id: current.id, model: current.model, provider_id: current.provider_id,
          upstream_model: current.upstream_model || null, started_at: current.started_at,
        } : null,
        queued: queue.length,
      };
    },

    // 入队一次检测，立刻返回记录（不等待检测完成）。调用方轮询 runs() 或 await waitFor(id)。
    // 调用方负责校验 model/provider 合法；这里只保证串行与落盘。
    // providerId + upstreamModel 共同构成定点身份；upstreamModel 为空表示该
    // 站点在路由里只有一条，目标解析器会自己确定。
    async run({ model, providerId = null, upstreamModel = null, rounds = 1, count = 3, tokenizer = false, timeoutSeconds = 180 } = {}) {
      if (!fpdEntry) {
        throw Object.assign(new Error('指纹检测器未安装（npm 可选依赖 lmfpd 缺失），请先运行 npm install'), { status: 503 });
      }
      const target = resolveTarget({ model, providerId, upstreamModel });
      if (!target) {
        throw Object.assign(new Error(`无法为 ${providerId ? `provider "${providerId}"` : `模型 "${model}"`} 构造检测目标`), { status: 400 });
      }
      // 身份以目标解析器实际选中的那条为准：它读的是当前配置，比调用方
      // 传进来的 upstreamModel 更能代表真正会被命中的上游。
      const pinnedUpstream = target.upstreamModel || upstreamModel || null;
      const record = {
        id: crypto.randomUUID(),
        created_at: new Date(now()).toISOString(),
        started_at: null,
        finished_at: null,
        status: 'queued',
        model,
        provider_id: providerId,
        upstream_model: pinnedUpstream,
        target_id: providerId ? `${providerId}::${pinnedUpstream || model}` : null,
        base_url: target.baseUrl,
        rounds: clampInt(rounds, 1, 10, 1),
        count: clampInt(count, 1, 3, 3),
        tokenizer: tokenizer === true,
        summary: null,
        error: null,
        pid: null,
        cancelRequested: false,
      };
      persist(record);
      queue.push({
        record,
        target,
        options: {
          rounds: record.rounds,
          count: record.count,
          tokenizer: record.tokenizer,
          timeoutSeconds: clampInt(timeoutSeconds, 30, 600, 180),
        },
      });
      drain();
      return record;
    },

    // 等待某次检测进入终态；已结束的直接返回。
    waitFor(id) {
      const existing = runs.find((r) => r.id === id);
      if (!existing) return Promise.reject(new Error(`未知检测记录：${id}`));
      if (TERMINAL.has(existing.status)) return Promise.resolve(existing);
      return new Promise((resolve) => {
        const list = waiters.get(id) || [];
        list.push(resolve);
        waiters.set(id, list);
      });
    },

    // 取消：排队中的直接出队；正在跑的杀进程（SIGTERM，5 秒不退再 SIGKILL）。
    cancel(id) {
      const queuedIdx = queue.findIndex((q) => q.record.id === id);
      if (queuedIdx !== -1) {
        queue.splice(queuedIdx, 1);
        finish(id, { status: 'cancelled', error: null });
        return true;
      }
      if (current && current.id === id) {
        // 标记必须落在 execute 持有的那个 record 引用上——索引里同 id 的对象
        // 已经被 persist 换成新副本，改它 close 处理器看不到。
        if (current.record) current.record.cancelRequested = true;
        const child = current.child;
        try { child?.kill('SIGTERM'); } catch {}
        // 兜底：SIGTERM 后仍不退出就强杀，避免队列被卡住。
        setTimeout(() => { try { if (child && child.exitCode == null) child.kill('SIGKILL'); } catch {} }, 5000).unref?.();
        return true;
      }
      return false;
    },

    clear() {
      runs = [];
      saveIndex(runs, indexPath);
      try {
        fs.rmSync(runsDir, { recursive: true, force: true });
      } catch { /* 目录不存在即可 */ }
      return true;
    },
  };
}

export { API_BY_TYPE };
