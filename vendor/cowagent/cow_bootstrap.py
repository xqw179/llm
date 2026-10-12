"""CowAgent sidecar 启动引导（由网关 server/src/core/cowagent-proxy.js 拉起）。

存在的唯一理由：CowAgent 的 app.py 假定自己是从仓库根目录、以
`python app.py` 的方式启动的，此时 sys.path[0] 是仓库根，`import channel`
这类包导入才成立。被其它进程用绝对路径 spawn 出来时 sys.path[0] 是
python.exe 所在目录，导入直接失败。这里显式把仓库根插回 sys.path 再交棒。

同时负责：
  - 把网关注入的 COW_GATEWAY_BASE_URL / COW_GATEWAY_API_KEY 写进
    config.json 的 custom_providers，让每个 agent 的模型都走网关出口；
  - COW_DATA_DIR 下的数据目录（config.json / team.json / workspace）
    与仓库源码分离，卸载时删数据不影响源码。

用法（正常不该手跑，网关会自动拉起）：
    python cow_bootstrap.py
"""
import json
import os
import sys
from pathlib import Path

# 仓库根 = 本文件所在目录。必须排在 sys.path[0]，否则包导入不到。
ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _gateway_settings():
    """从环境变量读网关出口。缺省回环 + 空 key，由 CowAgent 自己报错。"""
    base = os.environ.get("COW_GATEWAY_BASE_URL", "").strip()
    key = os.environ.get("COW_GATEWAY_API_KEY", "").strip()
    if not base:
        base = "http://127.0.0.1:17888/v1"
    return base, key


def _export_gateway_credentials():
    """把网关凭据透给 gateway 工具。

    工具只认 COW_GATEWAY_* 这一组环境变量，而 sidecar 注入的是同一组，
    所以这里本来是恒等的 —— 存在的意义是给"用户只想在控制台配、不想动
    sidecar"的情况留一个入口：config.json 里若写了 gateway_admin_key，
    在这里补成环境变量。config.json 在 logs/ 下（已 gitignore），可接受。
    """
    base, key = _gateway_settings()
    os.environ.setdefault("COW_GATEWAY_BASE_URL", base)
    if key:
        os.environ.setdefault("COW_GATEWAY_API_KEY", key)

    data_dir = Path(os.environ.get("COW_DATA_DIR") or (ROOT / "data")).expanduser()
    config_path = data_dir / "config.json"
    if not config_path.exists():
        return
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8-sig"))
    except Exception:
        return
    # admin key 单独一个字段：它比 local key 权限大，混在一个字段里会让
    # "只想给观测权"这种诉求无法表达。
    admin_key = str(cfg.get("gateway_admin_key") or "").strip()
    if admin_key:
        os.environ["COW_GATEWAY_ADMIN_KEY"] = admin_key
    # base_url 以 sidecar 注入为准（那是本机真实端口），配置里的只作兜底。
    if not os.environ.get("COW_GATEWAY_BASE_URL"):
        configured = str(cfg.get("gateway_base_url") or "").strip()
        if configured:
            os.environ["COW_GATEWAY_BASE_URL"] = configured


def _first_gateway_model(base, key):
    """问网关要一个真实可用的路由 ID 作默认模型。

    网关 /v1/models 返回的是 routes 的键，里面必然有模型；模板自带的
    deepseek-flash 之类不在其中。任何失败都返回 None，由调用方回退。
    """
    import urllib.error
    import urllib.request

    url = base.rstrip("/") + "/models"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    for item in payload.get("data") or []:
        model_id = item.get("id") if isinstance(item, dict) else None
        if model_id:
            return model_id
    return None


def _ensure_config():
    """保证数据目录里有一份指向网关的 config.json。

    只在文件不存在时创建：已存在的配置（用户在控制台改过的模型、
    agent 团队）一律不被覆盖。
    """
    data_dir = Path(os.environ.get("COW_DATA_DIR") or (ROOT / "data")).expanduser()
    data_dir.mkdir(parents=True, exist_ok=True)
    config_path = data_dir / "config.json"
    if config_path.exists():
        return

    template_path = ROOT / "config-template.json"
    if template_path.exists():
        cfg = json.loads(template_path.read_text(encoding="utf-8-sig"))
    else:
        cfg = {}

    base, key = _gateway_settings()
    # 默认模型必须取自网关的真实路由：模板里的 deepseek-flash 之类在本网关
    # 未必有对应 route，硬填会让首次对话直接 404。拉不到清单时才回退。
    default_model = _first_gateway_model(base, key) or "glm-5.3"
    # 走网关的 custom provider：api_base 指到 /v1，模型名用网关的路由 ID。
    # agent 团队里每个 agent 的 model 字段从这里可用的路由里选。
    cfg["bot_type"] = "custom:llgateway"
    cfg["custom_providers"] = [
        {
            "id": "llgateway",
            "name": "local-llm-gateway",
            "api_key": key,
            "api_base": base,
            "model": default_model,
        }
    ]
    cfg["model"] = default_model
    cfg.setdefault("channel_type", "web")
    cfg["web_host"] = "127.0.0.1"
    # 自我演化默认开：这是"可持续自我迭代"的开关，用户可在控制台关掉。
    cfg.setdefault("self_evolution_enabled", True)
    cfg.setdefault("agent", True)
    config_path.write_text(
        json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"[cow-bootstrap] wrote {config_path}", flush=True)


def main():
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    # CowAgent 用 get_data_root() 定位 config.json；未设置时它取仓库根，
    # 会把用户数据写进入库源码目录。先落成数据目录再交棒。
    os.environ.setdefault("COW_DATA_DIR", str(Path(ROOT / "data").resolve()))
    _export_gateway_credentials()
    _ensure_config()

    # 交棒给真正的入口。用 runpy 而不是 import app：app.py 以
    # __main__ 运行时才会启动渠道，import 只会定义函数。
    import runpy

    runpy.run_path(str(ROOT / "app.py"), run_name="__main__")


if __name__ == "__main__":
    main()
