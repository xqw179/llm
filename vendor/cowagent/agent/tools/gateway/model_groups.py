"""模型分组规则：主对话派活时按分组挑模型，失败时按分组内顺序降级。

规则定义在网关侧（providers.json 的 agent_model_groups），经环境变量
COW_MODEL_GROUPS 整块传进来。定义放在网关而不是这里，是为了让分组和路由
同源：分组里的模型名必须真是 routes 的键，挑出一个网关不认识的 ID 只会在
下一次调用时 404。

分层（重要）：
  - provider 级故障转移由网关自己完成。分组成员是"模型"，同一个模型背后
    可能有多个渠道；某个渠道超时时网关内部就切走了，agent 感知不到。
  - 这里负责的是模型级降级：整个模型都不可用（网关返回 502 之类）时，
    按分组的 fallback 顺序换下一个模型。
  两套机制不重叠：网关切渠道，这里切模型。
"""

import json
import os
from typing import Dict, List, Optional

from common.log import logger

_ENV = "COW_MODEL_GROUPS"


def _load_raw() -> Dict[str, dict]:
    raw = os.environ.get(_ENV, "").strip()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except ValueError:
        logger.warning("[model-groups] COW_MODEL_GROUPS 不是合法 JSON，分组规则忽略")
        return {}
    return parsed if isinstance(parsed, dict) else {}


class ModelGroupError(Exception):
    """分组不存在或组内没有可用模型。message 写给模型看。"""


class ModelGroupStore:
    """分组表的只读视图。每次访问都重新解析环境变量：网关重启并改分组后，
    sidecar 不用重启也能读到新规则（环境变量在 sidecar 自己这一侧当然不变，
    真正生效要等 sidecar 重拉；这里只是避免把陈旧快照缓存住）。"""

    def __init__(self):
        self._cache = None
        self._cache_raw = None

    def all(self) -> Dict[str, dict]:
        raw = os.environ.get(_ENV, "")
        if raw != self._cache_raw:
            self._cache_raw = raw
            self._cache = _load_raw()
        return self._cache

    def names(self) -> List[str]:
        return sorted(self.all().keys())

    def get(self, name: str) -> dict:
        group = self.all().get(name)
        if not isinstance(group, dict):
            raise ModelGroupError(
                f"模型分组 '{name}' 不存在。可用分组：{', '.join(self.names()) or '(无)'}"
            )
        return group

    def models(self, name: str) -> List[str]:
        """组内候选模型，按配置顺序（首选在前）。"""
        models = self.get(name).get("models") or []
        return [str(m).strip() for m in models if str(m).strip()]

    def fallback_models(self, name: str) -> List[str]:
        """兜底顺序。未单独配置时退回用 models 去掉首选——分组本身就是有序的，
        让"第二个候选"自动成为第一个的兜底，比要求用户写两遍更符合直觉。"""
        explicit = self.get(name).get("fallback_models")
        if isinstance(explicit, list) and explicit:
            return [str(m).strip() for m in explicit if str(m).strip()]
        models = self.models(name)
        return models[1:]

    def describe(self, name: str) -> str:
        group = self.get(name)
        desc = group.get("description") or ""
        models = self.models(name)
        fallback = self.fallback_models(name)
        lines = [f"分组 {name}" + (f"（{desc}）" if desc else "")]
        lines.append("候选模型（按顺序）：" + " -> ".join(models))
        if fallback:
            lines.append("兜底顺序：" + " -> ".join(fallback))
        return "\n".join(lines)


_store: Optional[ModelGroupStore] = None


def get_store() -> ModelGroupStore:
    global _store
    if _store is None:
        _store = ModelGroupStore()
    return _store
