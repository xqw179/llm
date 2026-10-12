"""LLM 网关控制工具：让 agent 看见并操作 local-llm-gateway。

为什么是工具而不是 provider：网关在 CowAgent 里已经是一个 custom provider
（模型出口），但那只能"用"，不能"看"和"管"。这个工具把网关的观测面和管理面
暴露给 agent，于是它可以回答"glm-5.3 现在健康吗"、"今天花了多少钱"、
"刚才那次请求为什么失败"，并按路由规则给子 agent 指派模型。

凭据只从环境变量读，不落 config.json：网关的 admin key 是管理面凭据，
写进 agent 的数据目录会让任何能读到该目录的人拿到全部上游渠道的控制权。
"""

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Optional

from agent.tools.base_tool import BaseTool, ToolResult
from common.log import logger
# 网关地址与凭据。默认回环，部署形态由 sidecar 的 bootstrap 注入环境变量。
_BASE_URL_ENV = "COW_GATEWAY_BASE_URL"
_ADMIN_KEY_ENV = "COW_GATEWAY_ADMIN_KEY"
_LOCAL_KEY_ENV = "COW_GATEWAY_API_KEY"

# 单次请求超时。网关侧有 request_timeout_ms / body_idle_ms 兜底，这里只防
# "网关整个没起来"时把 agent 循环挂死。
_HTTP_TIMEOUT = 20


class GatewayError(Exception):
    """网关不可达或返回了错误。message 是写给模型看的人话。"""


def _settings() -> dict:
    """读取连接参数。缺失时给出可操作的提示，而不是抛裸 KeyError。"""
    base = (os.environ.get(_BASE_URL_ENV) or "http://127.0.0.1:17888").rstrip("/")
    # admin key 管管理面（/api），缺了只能做观测，不能做变更。
    admin_key = os.environ.get(_ADMIN_KEY_ENV, "").strip()
    local_key = os.environ.get(_LOCAL_KEY_ENV, "").strip()
    if not admin_key and not local_key:
        raise GatewayError(
            "网关凭据未配置：请设置环境变量 "
            f"{_ADMIN_KEY_ENV}（管理面，可查看健康度/用量/日志）"
        )
    return {"base": base, "admin_key": admin_key, "local_key": local_key}


def _request(path: str, *, admin: bool = False, method: str = "GET", body: Optional[dict] = None,
             query: Optional[dict] = None) -> object:
    """打网关 HTTP 接口，返回解析后的 JSON。

    两套 key 不能混用：/api/* 只认 admin key，/v1/* 只认 local key。哪个优先
    都不对，所以按路径前缀决定用哪把，而不是按调用方传的 admin 标志 ——
    /v1/models 是观测动作但走推理面鉴权，按标志选会 401。

    base 可能是 http://host:port 或 http://host:port/v1（custom provider 的
    api_base 惯例带 /v1）。拼 /v1/ 时先把已存在的后缀去掉，否则会变成
    /v1/v1/models 吃一个 404。
    """
    cfg = _settings()
    base = cfg["base"]
    if path.startswith("/v1/") and base.endswith("/v1"):
        base = base[: -len("/v1")]
    if path.startswith("/api/") and base.endswith("/v1"):
        # /api 在 /v1 之外，同样不能带上推理面后缀
        base = base[: -len("/v1")]

    if path.startswith("/api/"):
        if not cfg["admin_key"]:
            raise GatewayError(
                f"该操作需要管理面凭据：请设置环境变量 {_ADMIN_KEY_ENV}"
            )
        key = cfg["admin_key"]
    else:
        if not cfg["local_key"]:
            raise GatewayError(
                f"该操作需要推理面凭据：请设置环境变量 {_LOCAL_KEY_ENV}"
            )
        key = cfg["local_key"]
    # admin 参数保留：调用方显式要求管理面时，即使路径不像 /api 也按管理面校验
    if admin and not cfg["admin_key"]:
        raise GatewayError(
            f"该操作需要管理面凭据：请设置环境变量 {_ADMIN_KEY_ENV}"
        )

    url = base + path
    if query:
        clean = {k: v for k, v in query.items() if v is not None}
        if clean:
            url += "?" + urllib.parse.urlencode(clean)

    data = None
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return json.loads(raw) if raw.strip() else None
    except urllib.error.HTTPError as err:
        # 网关的错误体是 {error:{type,message}}，直接透传比包一层更有诊断价值。
        detail = ""
        try:
            detail = json.loads(err.read().decode("utf-8", "replace")).get("error", {}).get("message", "")
        except Exception:
            pass
        raise GatewayError(f"网关返回 HTTP {err.code}: {detail or err.reason}")
    except urllib.error.URLError as err:
        raise GatewayError(f"连不上网关 {base}: {err.reason}")
    except ValueError as err:
        raise GatewayError(f"网关响应不是合法 JSON: {err}")


# ---- 呈现：把网关的结构化数据压成模型读得懂的紧凑文本 ----

def _fmt_num(value) -> str:
    if value is None:
        return "-"
    if isinstance(value, float):
        return f"{value:,.2f}" if value < 1000 else f"{value:,.0f}"
    return f"{value:,}" if isinstance(value, int) else str(value)


def _render_health(snapshot: dict) -> str:
    """健康度快照 -> 每渠道一行。重点是让模型看出"谁在冷却、谁快"。"""
    if not isinstance(snapshot, dict):
        return json.dumps(snapshot, ensure_ascii=False)
    rows = snapshot.get("providers") or snapshot.get("stats") or []
    if not rows:
        # 快照形状随版本变过，别猜：直接把键列出来让模型自己看。
        return json.dumps(snapshot, ensure_ascii=False)[:2000]
    lines = ["provider | model | 可用 | 连续失败 | 冷却到 | EWMA延迟 | 成功率"]
    for row in rows:
        pid = row.get("provider_id") or row.get("id") or "?"
        model = row.get("model") or "*"
        available = row.get("available")
        avail = "是" if available else ("否" if available is not None else "-")
        fails = row.get("consecutive_failures", "-")
        cooldown = row.get("cooldown_until") or "-"
        if isinstance(cooldown, str) and len(cooldown) > 19:
            cooldown = cooldown[11:19]
        ewma = row.get("ewma_ms") or row.get("latency_ewma_ms")
        success = row.get("success_rate")
        lines.append(
            f"{pid} | {model} | {avail} | {fails} | {cooldown} | "
            f"{_fmt_num(ewma)}ms | {_fmt_num(success)}"
        )
    return "\n".join(lines)


def _render_usage(usage: dict) -> str:
    if not isinstance(usage, dict):
        return json.dumps(usage, ensure_ascii=False)
    totals = usage.get("totals") or {}
    out = [
        f"调用 {_fmt_num(totals.get('calls'))} 次 | "
        f"输入 {_fmt_num(totals.get('input_tokens'))} tok | "
        f"输出 {_fmt_num(totals.get('output_tokens'))} tok | "
        f"缓存命中 {_fmt_num(totals.get('cache_read_tokens'))} tok | "
        f"成本 ${_fmt_num(totals.get('cost_usd'))}"
    ]
    groups = usage.get("groups") or []
    if groups:
        out.append("")
        out.append("按模型/渠道/客户端分组（前 15）：")
        for g in groups[:15]:
            out.append(
                f"- {g.get('model')} / {g.get('provider_id')} / {g.get('client_agent')}: "
                f"{_fmt_num(g.get('calls'))} 次, {_fmt_num(g.get('input_tokens'))} in, "
                f"{_fmt_num(g.get('output_tokens'))} out, ${_fmt_num(g.get('cost_usd'))}"
            )
    return "\n".join(out)


def _render_logs(logs) -> str:
    if not isinstance(logs, list) or not logs:
        return "没有日志条目"
    out = []
    for entry in logs[-15:]:
        status = entry.get("final_status")
        model = entry.get("model") or "-"
        provider = entry.get("provider_id") or "-"
        err = entry.get("error")
        ms = entry.get("duration_ms")
        line = f"[{status}] {model} via {provider} ({ms}ms)"
        if err:
            line += f" error={err}"
        # 400/超时这类要能看到 attempts 才能判断是不是"全冷却兜底试了一次"
        attempts = entry.get("attempts")
        if attempts:
            line += " attempts=" + ",".join(
                f"{a.get('provider_id')}:{a.get('status') or a.get('kind')}" for a in attempts
            )
        out.append(line)
    return "\n".join(out)


class GatewayTool(BaseTool):
    """观察和操作 local-llm-gateway：健康度、用量、日志、路由、模型清单。

    写操作（禁用渠道、改路由、重置健康度）都要求 agent 在调用前已经拿到用户
    明确授权，因为这些动作会立刻影响所有正在用网关的客户端。
    """

    name = "gateway"
    description = (
        "观察和操作本地 LLM 网关（local-llm-gateway），并管理子 agent 的模型。"
        "可用动作："
        "health（各渠道健康度、冷却、延迟）；"
        "usage（token 与成本统计，可按模型/渠道/客户端分组）；"
        "logs（最近请求日志，含失败原因与故障转移过程）；"
        "models（网关当前可路由的模型清单，给子 agent 指派模型前先查这个）；"
        "routes（某个模型的路由配置：有哪些渠道、优先级、是否启用）；"
        "providers（渠道清单及其启用状态）；"
        "reset_health（重置某个渠道的健康度，把它从冷却中放出）；"
        "set_provider_enabled（启用/禁用某个渠道）；"
        "test_model（用指定模型发一次探活请求）；"
        "list_agents（团队里有哪些 agent、各自用的什么模型）；"
        "set_agent_model（把某个 agent 的模型换成网关里的另一个路由）；"
        "recommend_model（按当前渠道健康度推荐可用模型）；"
        "list_model_groups（有哪些模型分组，每组有哪些模型和兜底顺序）；"
        "group_models（某个分组下的模型清单及当前可用渠道数）；"
        "assign_model_group（把 agent 绑到某个分组：自动设首选+兜底顺序）。"
        "给子 agent 派活的标准流程：先 list_model_groups 或 group_models 看分组里"
        "有哪些模型且当前可用，再 assign_model_group 绑定（或 set_agent_model 指定单个模型），"
        "模型名必须是网关的路由 ID。"
        "涉及改动的动作会立即影响所有正在使用网关的客户端，执行前必须先向用户确认。"
    )

    params = {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": [
                    "health", "usage", "logs", "models", "routes",
                    "providers", "reset_health", "set_provider_enabled", "test_model",
                    "list_agents", "set_agent_model", "recommend_model",
                    "list_model_groups", "group_models", "assign_model_group",
                ],
                "description": "要执行的动作",
            },
            "model": {
                "type": "string",
                "description": "模型 ID（网关路由名，如 glm-5.3）。routes/test_model/set_agent_model/assign_model_group 动作需要",
            },
            "provider_id": {
                "type": "string",
                "description": "渠道 ID。reset_health/set_provider_enabled 动作需要",
            },
            "agent_id": {
                "type": "string",
                "description": "agent ID。set_agent_model/assign_model_group 动作需要",
            },
            "group": {
                "type": "string",
                "description": "模型分组名。group_models/assign_model_group 动作需要",
            },
            "enabled": {
                "type": "boolean",
                "description": "set_provider_enabled 用：true 启用，false 禁用",
            },
            "prefer": {
                "type": "string",
                "description": "recommend_model 用：任务偏好，如 快/便宜/强，仅用于措辞",
            },
            "limit": {
                "type": "integer",
                "description": "logs 动作返回的条目数，默认 30，上限 200",
            },
        },
        "required": ["action"],
    }

    def is_available(self) -> bool:
        """网关没起来时工具照样注册（agent 仍可尝试并在报错里看到原因），
        但不可达会让每次调用都白等一轮超时，所以这里做一次轻量探测。"""
        try:
            _settings()
        except GatewayError:
            return False
        return True

    def execute(self, args: dict) -> ToolResult:
        action = str(args.get("action") or "").strip()
        try:
            handler = getattr(self, f"_do_{action}", None)
            if handler is None:
                return ToolResult.fail(
                    f"未知动作 '{action}'。可用：health/usage/logs/models/routes/"
                    f"providers/reset_health/set_provider_enabled/test_model/"
                    f"list_agents/set_agent_model/recommend_model/"
                    f"list_model_groups/group_models/assign_model_group"
                )
            return handler(args)
        except GatewayError as err:
            return ToolResult.fail(str(err))
        except Exception as err:
            logger.exception("[gateway] tool failed")
            return ToolResult.fail(f"网关工具内部错误: {err}")

    # ---- 观测 ----

    def _do_health(self, args: dict) -> ToolResult:
        return ToolResult.success(_render_health(_request("/api/health", admin=True)))

    def _do_usage(self, args: dict) -> ToolResult:
        return ToolResult.success(_render_usage(_request("/api/usage", admin=True)))

    def _do_logs(self, args: dict) -> ToolResult:
        limit = args.get("limit") or 30
        try:
            limit = max(1, min(int(limit), 200))
        except (TypeError, ValueError):
            limit = 30
        return ToolResult.success(_render_logs(_request("/api/logs", admin=True, query={"limit": limit})))

    def _do_models(self, args: dict) -> ToolResult:
        models = _request("/v1/models")
        ids = [m.get("id") for m in (models or {}).get("data", []) if isinstance(m, dict)]
        if not ids:
            return ToolResult.fail("网关没有注册任何模型路由")
        return ToolResult.success(
            "网关可路由的模型（给子 agent 指派 model 时用这些 ID）：\n" + "\n".join(f"- {i}" for i in ids)
        )

    def _do_routes(self, args: dict) -> ToolResult:
        model = (args.get("model") or "").strip()
        if not model:
            return ToolResult.fail("routes 动作需要 model 参数")
        routes = _request("/api/routes", admin=True)
        entry = (routes or {}).get(model)
        if entry is None:
            available = ", ".join(sorted((routes or {}).keys()))
            return ToolResult.fail(f"模型 '{model}' 没有路由配置。已配置的模型：{available}")
        return ToolResult.success(
            f"模型 {model} 的路由：\n" + json.dumps(entry, ensure_ascii=False, indent=2)
        )

    def _do_providers(self, args: dict) -> ToolResult:
        providers = _request("/api/providers", admin=True)
        items = providers if isinstance(providers, list) else (providers or {}).get("providers", [])
        if not items:
            return ToolResult.fail("网关没有配置任何渠道")
        lines = ["id | 名称 | 类型 | 启用"]
        for p in items:
            lines.append(
                f"{p.get('id')} | {p.get('name')} | {p.get('type')} | "
                f"{'是' if p.get('enabled') else '否'}"
            )
        return ToolResult.success("\n".join(lines))

    # ---- 操作（都会影响其他客户端，调用前必须已获用户确认）----

    def _do_reset_health(self, args: dict) -> ToolResult:
        provider_id = (args.get("provider_id") or "").strip()
        model = (args.get("model") or "").strip() or None
        if not provider_id:
            return ToolResult.fail("reset_health 需要 provider_id 参数")
        snapshot = _request(
            "/api/health/reset", admin=True, method="POST",
            body={"provider_id": provider_id, "model": model},
        )
        return ToolResult.success(
            f"已重置 {provider_id}"
            + (f"（模型 {model}）" if model else "（全部模型）")
            + " 的健康度：\n" + _render_health(snapshot)
        )

    def _do_set_provider_enabled(self, args: dict) -> ToolResult:
        provider_id = (args.get("provider_id") or "").strip()
        enabled = args.get("enabled")
        if not provider_id:
            return ToolResult.fail("set_provider_enabled 需要 provider_id 参数")
        if not isinstance(enabled, bool):
            return ToolResult.fail("set_provider_enabled 需要布尔参数 enabled")
        # 网关没有单独的启用开关端点，启用状态是渠道配置的一部分，
        # 必须整条 provider 记录 PUT（只改 enabled，其余字段原样带回）。
        current = _request(f"/api/providers/{urllib.parse.quote(provider_id)}", admin=True)
        if not isinstance(current, dict):
            return ToolResult.fail(f"取不到渠道 {provider_id} 的当前配置")
        payload = dict(current)
        payload["enabled"] = enabled
        payload.pop("api_key", None)  # 不回传凭据：网关对掩码/引用另有处理
        saved = _request(
            f"/api/providers/{urllib.parse.quote(provider_id)}", admin=True, method="PUT", body=payload
        )
        state = "启用" if enabled else "禁用"
        return ToolResult.success(f"已{state}渠道 {provider_id}")

    def _do_test_model(self, args: dict) -> ToolResult:
        model = (args.get("model") or "").strip()
        if not model:
            return ToolResult.fail("test_model 需要 model 参数")
        result = _request(
            "/api/test", admin=True, method="POST", body={"model": model}
        )
        return ToolResult.success(
            f"模型 {model} 探活结果：\n" + json.dumps(result, ensure_ascii=False, indent=2)[:2000]
        )

    # ---- 子 agent 模型指派 ----
    #
    # agent_delegate 只接受 agent_id + task，模型写死在目标 agent 的 profile 里。
    # 所以"给子 agent 换个更合适的模型"必须走 AgentAdminService.update_agent ——
    # 它是控制台自己用的同一入口，负责落盘、校验和 revision 冲突检测。

    def _agent_admin(self):
        """取 agent 管理服务。导入放在方法内：这个模块在工具装配期就会被
        import，那时 config 可能还没 load_config()，顶层 import 会炸。"""
        from agent.admin import get_agent_admin_service

        return get_agent_admin_service()

    def _do_list_agents(self, args: dict) -> ToolResult:
        try:
            snapshot = self._agent_admin().snapshot()
        except Exception as err:
            return ToolResult.fail(f"读不到 agent 团队: {err}")
        agents = snapshot.get("agents") or []
        if not agents:
            return ToolResult.fail("当前只有一个默认 agent，没有可指派的子 agent")
        lines = ["id | 名称 | 模型 | 启用 | 职责"]
        for a in agents:
            lines.append(
                f"{a.get('id')} | {a.get('name')} | {a.get('model') or '(跟随全局)'} | "
                f"{'是' if a.get('enabled', True) else '否'} | {a.get('description') or '-'}"
            )
        return ToolResult.success("\n".join(lines))

    def _do_set_agent_model(self, args: dict) -> ToolResult:
        agent_id = (args.get("agent_id") or "").strip()
        model = (args.get("model") or "").strip()
        if not agent_id:
            return ToolResult.fail("set_agent_model 需要 agent_id 参数")
        if not model:
            return ToolResult.fail("set_agent_model 需要 model 参数")

        # 模型必须是网关里真实存在的路由：写一个网关不认识的 ID，agent 下一次
        # 调用就会 404，而那时用户已经不知道是哪次改动造成的。
        available = self._gateway_models()
        if available and model not in available:
            return ToolResult.fail(
                f"网关没有模型 '{model}' 的路由。可用模型：{', '.join(available)}"
            )

        try:
            result = self._agent_admin().update_agent(agent_id, model=model)
        except Exception as err:
            return ToolResult.fail(f"设置失败: {err}")
        updated = result.get("agent") if isinstance(result, dict) else None
        name = (updated or {}).get("name") or agent_id
        return ToolResult.success(
            f"已将 agent「{name}」({agent_id}) 的模型设为 {model}。"
            f"新模型从下一轮对话开始生效。"
        )

    def _do_recommend_model(self, args: dict) -> ToolResult:
        """按当前健康度和任务性质推荐模型。

        推荐逻辑刻意简单：只看"现在哪些渠道真的可用"，不做成本/延迟打分。
        网关的 adaptive 路由自己会做那些，这里重复一遍只会给出互相矛盾的答案。
        """
        health = _request("/api/health", admin=True)
        # /api/health 直接返回 list（每渠道一条）；包一层 dict 的形态也见过
        rows = health if isinstance(health, list) else (
            health.get("providers") or health.get("stats") or []
        )

        # 候选取全部已注册路由，而不是只取健康表里出现的：健康快照只收录
        # "有过请求"的渠道，冷启动时一张空表会把所有健康模型都漏掉。
        # 健康数据只用来标注"已知可用/已知在冷却"，不用来筛选。
        all_models = self._gateway_models()
        if not all_models:
            return ToolResult.fail("网关没有注册任何模型路由")

        usable = {}
        cooling = set()
        for row in rows:
            model = row.get("model")
            if not model or model == "*":
                continue
            if row.get("available"):
                usable.setdefault(model, []).append(row)
            elif row.get("cooldown_until"):
                cooling.add(model)

        want = (args.get("prefer") or "").strip()
        # 已知可用的排前面，其余按注册顺序。同一档内按可用渠道数。
        def rank(item):
            model = item
            return (0 if model in usable else 1, -len(usable.get(model, [])))

        lines = [f"网关模型（偏好：{want or '无'}；标注为健康快照的已知状态，未标注=近期无请求）"]
        for model in sorted(all_models, key=rank):
            if model in usable:
                latencies = [
                    c.get("ewma_ms") or c.get("latency_ewma_ms") for c in usable[model]
                ]
                latencies = [x for x in latencies if isinstance(x, (int, float))]
                lat = f"，EWMA 延迟 {sum(latencies)/len(latencies):.0f}ms" if latencies else ""
                lines.append(f"- {model}: {len(usable[model])} 个可用渠道{lat}")
            elif model in cooling:
                lines.append(f"- {model}: 已知在冷却中，暂不建议")
            else:
                lines.append(f"- {model}: 无健康数据")
        return ToolResult.success("\n".join(lines))

    def _gateway_models(self):
        """网关当前可路由的模型 ID 列表。失败时返回空列表（调用方按"不校验"处理）。"""
        try:
            models = _request("/v1/models")
        except GatewayError:
            return []
        return [m.get("id") for m in (models or {}).get("data", []) if isinstance(m, dict)]

    # ---- 模型分组 ----
    #
    # 分组规则定义在网关侧（providers.json 的 agent_model_groups），经环境变量
    # 传进来。给子 agent 派活时的标准流程：list_model_groups 看有哪些组 ->
    # group_models 看某组里有哪些模型 -> assign_model_group 把 agent 绑到该组。
    # 组内第一个模型是首选，其余按顺序兜底（模型级降级；provider 级超时由
    # 网关自己切走，不经过这里）。

    def _store(self):
        from agent.tools.gateway.model_groups import get_store

        return get_store()

    def _do_list_model_groups(self, args: dict) -> ToolResult:
        store = self._store()
        names = store.names()
        if not names:
            return ToolResult.fail(
                "没有配置任何模型分组。请在 providers.json 的 agent_model_groups 里定义，"
                "例如 {\"fast\": {\"models\": [\"glm-5.3\"]}}"
            )
        lines = ["模型分组："]
        for name in names:
            lines.append(store.describe(name))
        return ToolResult.success("\n\n".join(lines))

    def _do_group_models(self, args: dict) -> ToolResult:
        group = (args.get("group") or "").strip()
        if not group:
            return ToolResult.fail("group_models 需要 group 参数（分组名）")
        store = self._store()
        try:
            models = store.models(group)
        except Exception as err:
            return ToolResult.fail(str(err))
        if not models:
            return ToolResult.fail(f"分组 '{group}' 里没有模型")
        # 附带当前健康度：派活前知道哪些真能用，比派完再发现 503 好
        health = _request("/api/health", admin=True)
        rows = health if isinstance(health, list) else (
            health.get("providers") or health.get("stats") or []
        )
        usable = {}
        for row in rows:
            if row.get("model") and row.get("available"):
                usable.setdefault(row["model"], 0)
                usable[row["model"]] += 1
        lines = [f"分组 {group} 的模型（按顺序，第一个是首选）："]
        for model in models:
            count = usable.get(model)
            # 健康快照只收录有过请求的渠道，"不在表里"是无数据而非不健康。
            # 说成"无可用渠道"会让 agent 把好模型判死，宁可不猜。
            lines.append(f"- {model}: {count} 个可用渠道" if count else f"- {model}: 无健康数据（未收录或近期无请求）")
        return ToolResult.success("\n".join(lines))

    def _do_assign_model_group(self, args: dict) -> ToolResult:
        agent_id = (args.get("agent_id") or "").strip()
        group = (args.get("group") or "").strip()
        if not agent_id:
            return ToolResult.fail("assign_model_group 需要 agent_id 参数")
        if not group:
            return ToolResult.fail("assign_model_group 需要 group 参数")
        store = self._store()
        try:
            models = store.models(group)
        except Exception as err:
            return ToolResult.fail(str(err))
        if not models:
            return ToolResult.fail(f"分组 '{group}' 里没有模型")

        # 首选必须落在分组内，否则"绑到分组"和实际用的模型对不上
        primary = (args.get("model") or "").strip() or models[0]
        if primary not in models:
            return ToolResult.fail(
                f"模型 '{primary}' 不在分组 '{group}' 里。该组可选：{', '.join(models)}"
            )
        try:
            self._agent_admin().update_agent(
                agent_id, model=primary, model_group=group,
                fallback_models=[m for m in models if m != primary],
            )
        except Exception as err:
            return ToolResult.fail(f"设置失败: {err}")
        fallback = [m for m in models if m != primary]
        return ToolResult.success(
            f"已将 agent {agent_id} 绑到分组 '{group}'：首选 {primary}"
            + (f"，兜底顺序 {' -> '.join(fallback)}" if fallback else "（组内无其他模型）")
            + "。整个模型不可用时按此顺序降级；provider 级超时由网关内部处理。"
        )
