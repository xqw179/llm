// 网关助手：把网关自身的状态（脱敏配置 + 日志切片）交给外部 CLI agent 分析，
// 让面板上能问"最近哪个渠道在失败""这条路由为什么不通"这类问题。
//
// 安全边界（这个模块存在的理由）：
//   CLI agent 默认就能读本机任意文件，实测 --yolo 下可以直接读出
//   config/providers.json 里的明文上游密钥。所以这里绝不让它接触真实配置：
//   每次任务都在临时工作区里跑，工作区内只有一份**脱敏副本**（密钥替换成
//   <REDACTED>）和**截断后的日志**。CLI 看不到原始文件路径，也就拿不到真密钥。
//
// 能力边界：只读。任务只能产出分析文本，不能改配置。任何"动手"的诉求都由
//   前端展示建议、用户确认后走既有的 persistConfigMutation 路径，不在本模块。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../config/loader.js';

const require = createRequire(path.join(ROOT, 'package.json'));

export const DEFAULT_TASK_DIR = path.join(ROOT, 'logs', 'assistant-tasks');
const MAX_TASKS = 100;
// 单次任务的硬上限。免费模型实测 3–20 秒，复杂分析可达 60 秒以上；
// 给足余量但必须有上限，否则子进程能永久占住并发槽。
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

// 日志切片上限：gateway.jsonl 实测 4MB/6848 行，整份塞进去会吃掉几万 token
// 且大概率触发免费模型的速率限制。取尾部若干行足够回答"最近出了什么问题"。
const MAX_LOG_LINES = 120;

// 内置任务模板。前端只允许选模板，不接受自由 prompt——这是把 CLI 的能力
// 限制在"分析网关"而不是"在本机执行任意任务"的关键约束。
export const TASK_TEMPLATES = {
  health: {
    label: '健康诊断',
    description: '检查 provider 失败、冷却状态与路由是否指向不可用通道',
    inputs: { config: true, logs: true },
    prompt: [
      '你在分析一个 LLM 网关的运行状态。下面给你两份数据。',
      '',
      '请回答：',
      '1. 哪些 provider 最近在持续失败？给出 provider_id 和错误类型。',
      '2. 有没有路由指向已停用的 provider，或优先级顺序不合理？',
      '3. 用三句话总结当前最值得处理的一个问题。',
      '不要输出配置修改命令，只做诊断。',
    ].join('\n'),
  },
  logs: {
    label: '日志问答',
    description: '从最近日志里找出错误分布、慢请求与异常模式',
    inputs: { config: false, logs: true },
    prompt: [
      '你在分析一个 LLM 网关的请求日志。下面给你最近若干条日志，每行一个 JSON。',
      '',
      '请回答：',
      '1. 按错误类型（final_status / kind）统计最近失败请求，列出数量和涉及的 provider。',
      '2. 找出耗时最长的几个请求，说明是哪个模型、哪个 provider。',
      '3. 有没有值得注意的异常模式（同一 provider 连续失败、某个模型反复超时等）？',
      '只做分析，不要给出修改命令。',
    ].join('\n'),
  },
  config: {
    label: '配置审查',
    description: '检查死配置、协议类型错配、优先级倒挂',
    // 配置审查不需要日志：日志切片是上下文里最大的一块，
    // 喂进去会让 token 翻十倍，且对判断配置问题毫无帮助。
    inputs: { config: true, logs: false },
    prompt: [
      '你在审查一个 LLM 网关的配置文件（密钥已脱敏）。',
      '',
      '请检查：',
      '1. 有没有 provider 已停用但仍被路由引用？',
      '2. 有没有路由的多个候选使用了相同的 base_url，可能导致重复故障？',
      '3. provider.type 与其 base_url 的端点语义是否匹配（例如 anthropic-messages 类型指向只支持 openai-chat 的地址）？',
      '4. 有没有 provider 从未被任何路由引用（闲置配置）？',
      '逐条列出问题，每条给出 provider_id 和建议。不要输出可直接执行的命令。',
    ].join('\n'),
  },
};

// 解析 cmd CLI。可选依赖，缺失时功能不可用而不是崩溃。
export function resolveCmdEntry() {
  // 依次尝试：环境变量覆盖 > node 同目录 > npm 全局 prefix > PATH 上的 cmd。
  // 不写死任何机器上的绝对路径——那是开发机的安装位置，换台机器就失效。
  const candidates = [
    process.env.LOCAL_LLM_GATEWAY_CMD,
    // npm 全局安装时，cmd 通常和 node 在同一个 bin 目录
    path.join(path.dirname(process.execPath), 'cmd'),
    // 网关可能被别的应用（如 OfficeAce）拉起，那个环境里 PATH 和 HOME 都被
    // 改写成宿主自己的沙箱目录，node 同目录也不是 npm 全局 bin。这里再从
    // npm 的全局 prefix 推导一次，避开对 PATH 的依赖。
    ...npmGlobalCmdCandidates(),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* 忽略 */ }
  }
  // 最后交给 PATH 解析（spawn 裸名字即可），用 which 判断是否存在
  try {
    const { execFileSync } = require('node:child_process');
    const found = execFileSync('which', ['cmd'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch { /* 没有就没有 */ }
  return null;
}

// 从 npm 的全局 prefix 推导 cmd 的位置。用 npm 自己的命令而不是读环境变量，
// 是因为被宿主应用拉起时 HOME 可能指向沙箱，~/.npmrc 之类都读不到。
function npmGlobalCmdCandidates() {
  const out = [];
  const { execFileSync } = require('node:child_process');
  for (const npmCmd of ['npm', path.join(path.dirname(process.execPath), 'npm')]) {
    try {
      const prefix = execFileSync(npmCmd, ['prefix', '-g'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      }).trim();
      if (prefix) {
        out.push(path.join(prefix, 'bin', 'cmd'));
        out.push(path.join(prefix, 'cmd'));
      }
    } catch { /* 这个 npm 不可用，试下一个 */ }
  }
  return out;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 把配置里的密钥全部替换成占位符。任何新增的密钥字段都必须在这里处理，
// 否则会通过任务工作区泄漏给外部模型。
export function sanitizeConfig(cfg, { redacted = '<REDACTED>' } = {}) {
  const copy = JSON.parse(JSON.stringify(cfg));
  for (const provider of copy.providers || []) {
    if (provider.api_key) provider.api_key = redacted;
    // headers 里也可能塞认证头
    for (const key of Object.keys(provider.headers || {})) {
      if (/auth|key|token|secret/i.test(key)) provider.headers[key] = redacted;
    }
  }
  for (const field of ['local_api_key', 'admin_api_key']) {
    if (copy.gateway?.[field]) copy.gateway[field] = redacted;
  }
  return copy;
}

// 解析 `cmd --list-models` 的文本输出。格式是两列：
//   <model-id>    <描述>
// 中间可能有多个空格。描述里带 FREE 的标出来，面板据此提示"不消耗额度"。
export function parseModelList(text) {
  const models = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trimEnd();
    if (!line || /^Available models/.test(line) || /^\s/.test(line)) continue;
    // 只认 "id + 至少两个空格 + 描述" 的行，避免把分类标题（如 Open Source）算进来
    const m = line.match(/^([A-Za-z0-9._\/:-]+)\s{2,}(.+)$/);
    if (!m) continue;
    const id = m[1];
    const description = m[2].trim();
    // 分类标题是单个英文单词（Open Source / Stealth / Anthropic 等），没有斜杠
    if (!id.includes('/') && !id.includes(':') && !id.includes('-')) continue;
    models.push({ id, description, free: /free/i.test(description) });
  }
  return models;
}

// 取日志尾部若干行。日志是 JSONL，单行可能很长（含请求体摘要），
// 所以同时限制单行长度，避免某一条超长记录把整个上下文撑爆。
export function sliceLogs(logPath, { lines = MAX_LOG_LINES, maxLineChars = 2000 } = {}) {  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    const all = raw.split('\n').filter(Boolean);
    return all.slice(-lines).map((line) => (line.length > maxLineChars
      ? `${line.slice(0, maxLineChars)}…<truncated>`
      : line)).join('\n');
  } catch {
    return '';
  }
}

function loadIndex(indexPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const tasks = Array.isArray(raw?.tasks) ? raw.tasks : [];
    return tasks.filter((t) => t && typeof t.id === 'string');
  } catch {
    return [];
  }
}

function saveIndex(tasks, indexPath) {
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, indexPath);
}

/**
 * 创建一个网关助手任务执行器。
 *
 * 每次任务：
 *   1. 建临时工作区（mkdtemp，权限 700）
 *   2. 写入脱敏配置 + 日志切片
 *   3. 以该目录为 cwd 启动 CLI，禁止它看到仓库根目录
 *   4. 收集 NDJSON 事件，提取最终文本
 *   5. 删除临时工作区
 *
 * 并发限制为 1：实测 3 个并发会让单次耗时从 12 秒退化到 19 秒以上，
 * 且免费模型容易触发速率限制。排队比并发更可控。
 */
export function createTaskRunner({
  taskDir = DEFAULT_TASK_DIR,
  indexPath = path.join(DEFAULT_TASK_DIR, 'index.json'),
  resolveCmd = resolveCmdEntry,
  spawnFn = spawn,
  buildSnapshot,           // (app) => { config, logs }
  logPath = path.join(ROOT, 'logs', 'gateway.jsonl'),
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxTasks = MAX_TASKS,
  model = 'reflection/beam:free',
} = {}) {
  if (typeof buildSnapshot !== 'function') throw new TypeError('buildSnapshot is required');

  let tasks = loadIndex(indexPath);
  const queue = [];
  const waiters = new Map();
  let current = null;
  // 模型清单缓存：--list-models 要 5 秒，面板不必每次都等。
  let modelCache = null;

  function persist(task) {
    tasks = [task, ...tasks.filter((t) => t.id !== task.id)].slice(0, maxTasks);
    saveIndex(tasks, indexPath);
  }

  function finish(id, patch) {
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const next = { ...tasks[idx], ...patch, finished_at: new Date(now()).toISOString() };
    persist(next);
    const pending = waiters.get(id);
    if (pending) {
      waiters.delete(id);
      for (const resolve of pending) resolve(next);
    }
    return next;
  }

  // 从 NDJSON 事件流里抽最终文本。CLI 的 result 行有 finalText，
  // 事件流里还有 text_delta——前者更可靠（已拼接完整）。
  function parseResult(stdout) {
    let finalText = '';
    let usage = null;
    let subtype = null;
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { continue; }
      if (parsed.type === 'result') {
        finalText = typeof parsed.finalText === 'string' ? parsed.finalText : '';
        usage = parsed.usage || null;
        subtype = parsed.subtype || null;
      }
    }
    return { finalText, usage, subtype };
  }

  function execute(task, cmdEntry) {
    return new Promise((resolve) => {
      let workDir = null;
      // 数据直接内联进 prompt，不走 read 工具。实测同一个 13KB 配置文件：
      // 内联 2.2 万 token，让它自己 read 要 9.2 万——read 工具会把内容反复
      // 读进上下文，成本高四倍。内联还顺带杜绝了它去读工作区外的文件。
      let prompt;
      try {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-task-'));
        fs.chmodSync(workDir, 0o700);
        const template = TASK_TEMPLATES[task.template];
        const parts = [template.prompt];
        if (template.inputs.config) {
          parts.push('\n=== 网关配置（密钥已脱敏）===\n'
            + JSON.stringify(buildSnapshot().config, null, 2));
        }
        if (template.inputs.logs) {
          parts.push('\n=== 最近日志 ===\n' + buildSnapshot().logs);
        }
        prompt = parts.join('\n');
      } catch (err) {
        resolve(finish(task.id, { status: 'failed', error: `准备任务数据失败：${err.message}` }));
        return;
      }

      const args = [
        '-p', prompt,
        '-m', task.model,
        '--output-format', 'json',
        '--no-auto-update',
        '--no-session',
        // 数据已内联，不需要任何工具。显式不给 --yolo（实测它会放开
        // 全部权限，可直接读出网关真实密钥）。
        '--tools-enable', '',
      ];

      let child;
      try {
        child = spawnFn(cmdEntry, args, {
          cwd: workDir,                    // 关键：CLI 只能看到临时目录
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' },
        });
      } catch (err) {
        cleanup(workDir);
        resolve(finish(task.id, { status: 'failed', error: `无法启动 CLI：${err.message}` }));
        return;
      }
      current = { ...current, child, pid: child.pid || null, workDir };
      const idx = tasks.findIndex((t) => t.id === task.id);
      if (idx !== -1) persist({ ...tasks[idx], status: 'running', started_at: new Date(now()).toISOString(), pid: child.pid || null });

      let stdout = '';
      let stderr = '';
      let settled = false;
      // --output-format json 每轮都吐完整事件流，run_end 内嵌 nextState（整段
      // 对话历史 + modState），单行实测可达 150KB。health 模板内联 120 行日志
      // 时整体输出实测 8.3MB，远超原先 4MB 的硬上限。而旧实现
      // `if (stdout.length < MAX_OUT) stdout += ...` 一旦触顶就把后续 chunk
      // 全部丢弃——{"type":"result",...} 恰恰是最后一行，于是 finalText 永远是
      // 空串：任务报 done，结果却什么都没有。
      //
      // 改成滑窗保尾：result 行必在流末尾，保尾才保得住它。上限提到 32MB，
      // 给 8.3MB 的实测值留一个数量级余量。
      const MAX_OUT = 32 * 1024 * 1024;
      child.stdout?.on('data', (c) => {
        stdout += c.toString();
        if (stdout.length > MAX_OUT) stdout = stdout.slice(stdout.length - MAX_OUT);
      });
      child.stderr?.on('data', (c) => { stderr += c.toString(); });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        cleanup(workDir);
        resolve(finish(task.id, { status: 'failed', error: `任务超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` }));
      }, timeoutMs);
      timer.unref?.();

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup(workDir);
        resolve(finish(task.id, { status: 'failed', error: `CLI 异常：${err.message}` }));
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup(workDir);

        if (task.cancelRequested) {
          resolve(finish(task.id, { status: 'cancelled' }));
          return;
        }

        const { finalText, usage, subtype } = parseResult(stdout);
        if (subtype === 'error' || (!finalText && code !== 0)) {
          const tail = stderr.trim().split('\n').filter(Boolean).pop();
          resolve(finish(task.id, {
            status: 'failed',
            error: (tail || `CLI 退出（code=${code}）`).slice(0, 500),
            usage,
          }));
          return;
        }
        resolve(finish(task.id, { status: 'done', result: finalText, usage }));
      });
    });
  }

  function cleanup(dir) {
    if (!dir) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  }

  function drain() {
    if (current || queue.length === 0) return;
    const { task } = queue.shift();
    const cmdEntry = resolveCmd();
    if (!cmdEntry) {
      finish(task.id, { status: 'failed', error: '未找到 cmd CLI，请先安装 command-code' });
      drain();
      return;
    }
    // started_at 在出队时才有值（入队那一刻还是 null），这里同步写进 current，
    // 否则 status().running 会一直报 started_at: null，面板上显示「开始于 —」。
    const startedAt = new Date(now()).toISOString();
    task.started_at = startedAt;
    current = { id: task.id, template: task.template, started_at: startedAt, child: null, pid: null, workDir: null, task };
    execute(task, cmdEntry).then(() => {
      current = null;
      drain();
    }, (err) => {
      current = null;
      finish(task.id, { status: 'failed', error: String(err?.message || err) });
      drain();
    });
  }

  return {
    tasks: () => tasks.slice(),
    get: (id) => tasks.find((t) => t.id === id) || null,

    status() {
      return {
        available: Boolean(resolveCmd()),
        running: current ? { id: current.id, template: current.template, started_at: current.started_at } : null,
        queued: queue.length,
      };
    },

    // 列出 CLI 可用模型。`cmd --list-models` 实测要 5 秒左右，所以结果缓存
    // 一段时间——面板每次打开都拉一遍会很慢，而模型清单不会分钟级变化。
    async models({ maxAgeMs = 10 * 60 * 1000 } = {}) {
      if (modelCache && now() - modelCache.at < maxAgeMs) return modelCache.models;
      const cmdEntry = resolveCmd();
      if (!cmdEntry) return [];
      const text = await new Promise((resolve) => {
        let out = '';
        let child;
        try {
          child = spawnFn(cmdEntry, ['--list-models'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch { resolve(''); return; }
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(out); }, 30000);
        timer.unref?.();
        child.stdout?.on('data', (c) => { out += c.toString(); });
        child.once('error', () => { clearTimeout(timer); resolve(''); });
        child.once('close', () => { clearTimeout(timer); resolve(out); });
      });
      const models = parseModelList(text);
      if (models.length) modelCache = { at: now(), models };
      return models;
    },

    async run({ template, model: modelOverride } = {}) {
      if (!TASK_TEMPLATES[template]) {
        throw Object.assign(new Error(`未知任务模板：${template}`), { status: 400 });
      }
      const task = {
        id: crypto.randomUUID(),
        created_at: new Date(now()).toISOString(),
        started_at: null,
        finished_at: null,
        status: 'queued',
        template,
        model: typeof modelOverride === 'string' && modelOverride.trim() ? modelOverride.trim() : model,
        result: null,
        usage: null,
        error: null,
        pid: null,
        cancelRequested: false,
      };
      persist(task);
      queue.push({ task });
      drain();
      return task;
    },

    waitFor(id) {
      const existing = tasks.find((t) => t.id === id);
      if (!existing) return Promise.reject(new Error(`未知任务：${id}`));
      if (TERMINAL.has(existing.status)) return Promise.resolve(existing);
      return new Promise((resolve) => {
        const list = waiters.get(id) || [];
        list.push(resolve);
        waiters.set(id, list);
      });
    },

    cancel(id) {
      const queuedIdx = queue.findIndex((q) => q.task.id === id);
      if (queuedIdx !== -1) {
        queue.splice(queuedIdx, 1);
        finish(id, { status: 'cancelled' });
        return true;
      }
      if (current && current.id === id) {
        if (current.task) current.task.cancelRequested = true;
        const child = current.child;
        try { child?.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { if (child && child.exitCode == null) child.kill('SIGKILL'); } catch {} }, 5000).unref?.();
        return true;
      }
      return false;
    },

    clear() {
      tasks = [];
      saveIndex(tasks, indexPath);
      return true;
    },
  };
}

export { MAX_LOG_LINES };
