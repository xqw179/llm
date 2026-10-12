"""Per-agent fallback chain：让每个 agent 有自己的模型降级顺序。

CowAgent 原生的 chat_fallback 是全局一条链（读 conf()["chat_fallback"]）。
多个 agent 共用一条链有两个问题：给 writer 配的兜底模型会同样作用到 coder
身上；而并发跑两个 agent 时改写全局配置会互相覆盖。

这里按 A 方案做隔离：给每个 AgentLLMModel 实例挂一份自己的 chain，从
agent 的 profile（model_group / fallback_models）和分组规则推导，完全不走
conf()。实现上用实例方法覆盖而不是改上游源码 —— vendor 进来的 783 个文件
越少改动，以后同步上游越省事。

分层：provider 级故障转移由网关自己完成（同模型多渠道内部切走），这里只负责
模型级降级 —— 整个模型不可用时按顺序换下一个模型。
"""

from typing import List, Optional

from common.log import logger

# 与 AgentLLMModel.fallback_config 返回同构：{"chain": [{provider, model}, ...]}
# provider 用 bot_type 的写法。模型出口统一走本网关的 custom provider，
# 所以每个 link 的 provider 都是"当前 agent 自己解析出的那个"。


def _agent_profile(agent_bridge, agent_id: Optional[str]):
    """按 agent_id 取 profile。取不到时返回 None（调用方回退到全局链）。"""
    if not agent_id:
        return None
    try:
        return agent_bridge.agent_registry.get(agent_id, require_enabled=False)
    except Exception:
        return None


def _chain_from_models(models: List[str], provider: str) -> List[dict]:
    """模型名列表 -> fallback chain。去掉空值，保持顺序（顺序即优先级）。"""
    chain = []
    seen = set()
    for model in models:
        model = (model or "").strip()
        if not model:
            continue
        key = (provider, model)
        if key in seen:
            continue
        seen.add(key)
        chain.append({"provider": provider, "model": model})
    return chain


def resolve_agent_fallback_chain(agent_bridge, agent_id: Optional[str], primary_model: str) -> Optional[List[dict]]:
    """推导某个 agent 的兜底链。返回 None 表示"没有 per-agent 规则"，
    调用方应继续用 CowAgent 原生的全局链。

    优先级：profile.fallback_models（最具体）> profile.model_group 的兜底顺序。
    """
    profile = _agent_profile(agent_bridge, agent_id)
    if profile is None:
        return None

    provider = profile.bot_type or "custom:llgateway"
    explicit = getattr(profile, "fallback_models", None)
    if isinstance(explicit, list) and explicit:
        chain = _chain_from_models([str(m) for m in explicit], provider)
        if chain:
            return chain

    group_name = getattr(profile, "model_group", None)
    if not group_name:
        return None

    try:
        from agent.tools.gateway.model_groups import get_store

        store = get_store()
        chain = _chain_from_models(store.fallback_models(str(group_name)), provider)
    except Exception as err:
        logger.warning(f"[agent-fallback] 分组 '{group_name}' 解析失败: {err}")
        return None
    return chain or None


def install_agent_fallback(agent_bridge) -> None:
    """给 AgentBridge 装 per-agent fallback 解析。幂等，可重复调用。

    做法：包住 create_agent 返回的 agent 的 model 实例，把它的
    fallback_config 换成按 agent 维度解析的版本。原方法保存为
    _global_fallback_config，没有 per-agent 规则时回退到它。
    """
    if getattr(agent_bridge, "_agent_fallback_installed", False):
        return

    original_create = agent_bridge.create_agent

    def create_agent_with_fallback(system_prompt, tools=None, **kwargs):
        agent = original_create(system_prompt, tools, **kwargs)
        model = getattr(agent, "model", None)
        if model is None or not hasattr(model, "fallback_config"):
            return agent

        agent_id = getattr(model, "agent_id", None) or kwargs.get("agent_id")
        global_config = model.fallback_config

        def fallback_config():
            try:
                chain = resolve_agent_fallback_chain(agent_bridge, agent_id, getattr(model, "model", ""))
            except Exception as err:
                logger.warning(f"[agent-fallback] 解析失败，回退全局链: {err}")
                chain = None
            if chain is None:
                return global_config()
            return {"chain": chain}

        model.fallback_config = fallback_config
        return agent

    agent_bridge.create_agent = create_agent_with_fallback
    agent_bridge._agent_fallback_installed = True
