// 把扫描结果渲染成 docs/项目索引.md 与 docs/接口规范.md。

import { FILE_PURPOSE, MODULE_PURPOSE } from './file-purposes.mjs';
import { ROUTE_DESC } from './route-descriptions.mjs';

export function renderProjectIndex(model) {
  const { meta, files, symbols, routes, imports, modules } = model;
  const L = [];
  L.push('# 项目索引');
  L.push('');
  L.push('> 本文件由 `npm run docs:index`（scripts/docs-index.mjs）静态扫描生成，请勿手工编辑；');
  L.push('> 修改后请重新运行该命令刷新。');
  L.push('');
  L.push('## 基本信息');
  L.push('');
  L.push(`- **项目名称**: local-llm-gateway`);
  L.push(`- **技术栈**: Node.js (ESM) / Express 4 / React 18 + Vite`);
  L.push(`- **扫描提交**: ${meta.commit}`);
  L.push(`- **生成时间**: ${meta.generatedAt}`);
  L.push(`- **统计**: ${files.length} 个源文件 / ${symbols.length} 个符号 / ${routes.length} 条 HTTP 路由`);
  L.push('');
  L.push('## 目录结构');
  L.push('');
  L.push('```');
  L.push('local-llm-gateway/');
  for (const line of model.tree) L.push(`  ${line}`);
  L.push('```');
  L.push('');
  L.push('## 模块清单');
  L.push('');
  for (const m of modules) {
    L.push(`### ${m.name}`);
    L.push('');
    L.push(`- **路径**: \`${m.name}\``);
    L.push(`- **职责**: ${m.purpose}`);
    if (m.files.length) {
      L.push('- **文件**:');
      for (const f of m.files) L.push(`  - \`${f}\``);
    }
    L.push('');
  }
  L.push('## 文件与符号清单');
  L.push('');
  L.push('| 文件 | 职责 | 公开符号 |');
  L.push('|------|------|----------|');
  for (const f of files) {
    const exported = symbols.filter((s) => s.file === f && s.exported).map((s) => `\`${s.name}\``).join(', ');
    const purpose = FILE_PURPOSE[f] || '(待补充：见文件头注释)';
    L.push(`| \`${f}\` | ${purpose} | ${exported || '—'} |`);
  }
  L.push('');
  L.push('## 依赖关系（节选核心链路）');
  L.push('');
  L.push('```');
  for (const line of model.depHighlights) L.push(line);
  L.push('```');
  L.push('');
  L.push('## HTTP 路由索引');
  L.push('');
  L.push('详见 [接口规范.md](./接口规范.md)。下表为汇总：');
  L.push('');
  L.push('| 方法 | 路径 | 实现位置 |');
  L.push('|------|------|----------|');
  for (const r of routes.filter((x) => x.group !== 'test-mock')) {
    L.push(`| ${r.method} | \`${r.fullPath}\` | \`${r.file}:${r.line}\` |`);
  }
  L.push('');
  return L.join('\n');
}

export function renderApiSpec(model) {
  const { meta, routes } = model;
  const L = [];
  L.push('# 接口规范');
  L.push('');
  L.push('> 本文件由 `npm run docs:index`（scripts/docs-index.mjs）静态扫描生成，请勿手工编辑。');
  L.push('> 描述来自路由定义处的行内注释；空白表示源码未注释，属于文档化缺口。');
  L.push('');
  L.push(`- **扫描提交**: ${meta.commit}`);
  L.push(`- **生成时间**: ${meta.generatedAt}`);
  L.push('');
  const groups = [
    ['/v1 推理接口（对外）', routes.filter((r) => r.group === 'v1')],
    ['/api 管理接口', routes.filter((r) => r.group === 'api')],
    ['其它（静态/心跳/回退）', routes.filter((r) => r.group === 'other')],
  ];
  for (const [title, list] of groups) {
    if (!list.length) continue;
    L.push(`## ${title}`);
    L.push('');
    L.push('| 方法 | 路径 | 描述 | 实现位置 |');
    L.push('|------|------|------|----------|');
    for (const r of list) {
      const desc = ROUTE_DESC[`${r.method} ${r.fullPath}`] || r.comment || '（源码未注释）';
      L.push(`| ${r.method} | \`${r.fullPath}\` | ${desc} | \`${r.file}:${r.line}\` |`);
    }
    L.push('');
  }
  const mocks = routes.filter((r) => r.group === 'test-mock');
  if (mocks.length) {
    L.push('## 附：测试桩路由（tests/fake-upstream.js，非网关自身接口）');
    L.push('');
    L.push('| 方法 | 路径 | 实现位置 |');
    L.push('|------|------|----------|');
    for (const r of mocks) L.push(`| ${r.method} | \`${r.fullPath}\` | \`${r.file}:${r.line}\` |`);
    L.push('');
  }
  return L.join('\n');
}
