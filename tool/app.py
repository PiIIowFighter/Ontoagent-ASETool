#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Ontoagent Web Tool: 支持上传文本构建树 + 聊天式需求澄清
"""
import json
import os
import re
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from flask import Flask, request, jsonify, send_from_directory
from flask_cors import CORS

# 项目根目录（仓库）
_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

# Web 工具目录与独立产出目录（与仓库根 output 流程分离）
TOOL_ROOT = Path(__file__).resolve().parent
TOOL_OUTPUT = TOOL_ROOT / "output"
TOOL_SAVE_TREE = TOOL_OUTPUT / "save_tree"
PROJECT_SAVE_TREE = _REPO_ROOT / "output" / "save_tree"
LEGACY_SESSIONS_DIR = _REPO_ROOT / "output" / "tool" / "sessions"

app = Flask(__name__, static_folder="static", static_url_path="")
CORS(app)

# 会话存储: session_id -> { conversation_history, tree_path, title? }
_sessions: Dict[str, Any] = {}
SESSIONS_DIR = TOOL_OUTPUT / "sessions"
# 前端侧边栏多会话列表（原 localStorage ontoagent_chats）
UI_CHATS_FILE = TOOL_OUTPUT / "ui_chats.json"


def _conversation_session_root() -> Path:
    """对话会话 JSON 固定保存在工具目录 tool/output/sessions 下，与客户端 output_root 设置无关。"""
    return TOOL_OUTPUT.resolve()


def _migrate_legacy_sessions_into_tool() -> None:
    """将仓库旧路径 output/tool/sessions 下的会话文件复制到 tool/output/sessions（不覆盖已有文件）。"""
    if not LEGACY_SESSIONS_DIR.is_dir():
        return
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    for f in LEGACY_SESSIONS_DIR.glob("*.json"):
        dest = SESSIONS_DIR / f.name
        if dest.exists():
            continue
        try:
            shutil.copy2(f, dest)
        except OSError:
            pass

# 构建树时中间文件目录名（位于 output_root 下，与 save_tree 分离）
TREE_BUILD_WORK_DIR_NAME = "tree_build"


def _allowed_path_roots() -> List[Path]:
    return [
        TOOL_ROOT.resolve(),
        TOOL_OUTPUT.resolve(),
        _REPO_ROOT.resolve(),
        Path.home().resolve(),
    ]


def _is_under_allowed_root(path: Path) -> bool:
    try:
        resolved = path.resolve()
    except OSError:
        return False
    for root in _allowed_path_roots():
        try:
            resolved.relative_to(root)
            return True
        except ValueError:
            continue
    return False


def _resolve_user_path_string(raw: str) -> Tuple[Optional[Path], Optional[str]]:
    """将用户输入解析为绝对 Path：非绝对路径按 TOOL_ROOT 相对解析。"""
    try:
        p = Path(raw.strip()).expanduser()
        if not p.is_absolute():
            p = (TOOL_ROOT / p).resolve()
        else:
            p = p.resolve()
    except OSError as e:
        return None, f"路径无效: {e}"
    if not _is_under_allowed_root(p):
        return None, "路径必须在工具目录、项目目录或用户主目录下"
    return p, None


def _parse_custom_storage_path(raw: str) -> Tuple[Optional[Path], Optional[str]]:
    if not raw or not str(raw).strip():
        return None, "自定义路径为空"
    p, err = _resolve_user_path_string(raw)
    if err:
        return None, err
    if p.exists() and p.is_file():
        return None, "自定义存储路径必须是目录，不能是文件"
    return p, None


def _parse_storage_dir(
    raw: Optional[str], must_exist: bool = False
) -> Tuple[Optional[Path], Optional[str]]:
    if not raw or not str(raw).strip():
        return None, "路径为空"
    p, err = _resolve_user_path_string(raw)
    if err:
        return None, err
    if p.exists():
        if not p.is_dir():
            return None, "路径必须是目录，不能是文件"
    elif must_exist:
        return None, "目录不存在"
    return p, None


def _path_for_settings_display(p: Path) -> str:
    """尽量返回相对 TOOL_ROOT 的 POSIX 路径（含 ../），否则返回绝对路径字符串。"""
    r = p.resolve()
    t = TOOL_ROOT.resolve()
    try:
        rel = r.relative_to(t)
        return rel.as_posix()
    except ValueError:
        pass
    try:
        return Path(os.path.relpath(r, t)).as_posix()
    except (ValueError, OSError):
        return str(r)


def _preferred_tree_dirs_from_data(data: Dict[str, Any]) -> List[Path]:
    raw = (data.get("tree_read_dir") or "").strip()
    if not raw:
        return []
    p, err = _parse_storage_dir(raw, must_exist=False)
    if err or p is None:
        return []
    return [p]


def _resolve_build_paths_from_form() -> Tuple[Optional[Path], Optional[Path], Optional[str]]:
    out_raw = (request.form.get("output_root") or "").strip()
    tree_raw = (request.form.get("tree_read_dir") or "").strip()
    if out_raw and tree_raw:
        out, e1 = _parse_storage_dir(out_raw, must_exist=False)
        if e1:
            return None, None, e1
        tr, e2 = _parse_storage_dir(tree_raw, must_exist=False)
        if e2:
            return None, None, e2
        return out, tr, None
    storage_mode = request.form.get("storage_mode", "default")
    custom_storage = (request.form.get("custom_storage_path") or "").strip()
    save_dir, s_err = _resolve_build_save_dir(storage_mode, custom_storage or None)
    if s_err:
        return None, None, s_err
    tree_read = save_dir
    if save_dir.name == "save_tree":
        output_root = save_dir.parent
    else:
        output_root = save_dir
    return output_root, tree_read, None


def _dialog_initial_abs(initial_dir: Optional[str]) -> str:
    if not initial_dir or not str(initial_dir).strip():
        return ""
    p, err = _parse_storage_dir(initial_dir.strip(), must_exist=False)
    if err or not p:
        return ""
    return str(p)


def _pick_folder_dialog_win_tk_subprocess(
    initial_dir: Optional[str],
) -> Tuple[Optional[str], Optional[str]]:
    """独立 Python 子进程弹出 tk 选夹；Windows 下 SetForegroundWindow 尝试置于前台。"""
    init = _dialog_initial_abs(initial_dir)
    code = (
        "import sys; import tkinter as tk; from tkinter import filedialog; "
        "ini=%r; "
        "r=tk.Tk(); r.withdraw(); r.attributes('-topmost',True); "
        "r.update(); "
        "(__import__('ctypes').windll.user32.SetForegroundWindow(int(r.winfo_id())) "
        " if sys.platform=='win32' else None); "
        "p=(filedialog.askdirectory(initialdir=ini,parent=r,mustexist=False) "
        " if ini else filedialog.askdirectory(parent=r,mustexist=False)); "
        "r.destroy(); print(p or '', end='')"
    ) % (init,)
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    try:
        proc = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            text=True,
            timeout=600,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        return None, str(e)
    out = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    if proc.returncode != 0:
        detail = stderr[:400] if stderr else f"exit {proc.returncode}"
        return None, f"tk_folder_dialog_failed:{detail}"

    if not out:
        # 对话框已正常弹出但用户未选路径（取消）— 不得再打开第二个系统对话框
        return None, "未选择文件夹"

    return out, None


def _pick_folder_dialog_win_powershell(
    initial_dir: Optional[str],
) -> Tuple[Optional[str], Optional[str]]:
    env = os.environ.copy()
    if initial_dir and str(initial_dir).strip():
        try:
            env["TA_INITIAL"] = str(Path(initial_dir.strip()).expanduser().resolve())
        except OSError:
            env.pop("TA_INITIAL", None)
    else:
        env.pop("TA_INITIAL", None)
    ps = (
        "Add-Type -AssemblyName System.Windows.Forms; "
        "$f = New-Object System.Windows.Forms.FolderBrowserDialog; "
        "$f.Description = '选择文件夹'; "
        "if ($env:TA_INITIAL) { $f.SelectedPath = $env:TA_INITIAL }; "
        "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) "
        "{ Write-Output $f.SelectedPath }"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Sta", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=120,
            env=env,
            encoding="utf-8",
            errors="replace",
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        return None, str(e)
    out = (proc.stdout or "").strip()
    if not out:
        return None, "未选择文件夹（PowerShell 对话框可能开在浏览器后面，请查看任务栏）"
    return out, None


def _pick_folder_dialog(initial_dir: Optional[str] = None) -> Tuple[Optional[str], Optional[str]]:
    if sys.platform == "win32":
        picked, err = _pick_folder_dialog_win_tk_subprocess(initial_dir)
        if picked:
            return picked, None
        if err == "未选择文件夹":
            return None, err
        picked2, err2 = _pick_folder_dialog_win_powershell(initial_dir)
        if picked2:
            return picked2, None
        return None, (err2 or err or "无法打开文件夹选择对话框")
    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError:
        return None, "当前环境不支持文件夹选择，请手动输入路径"
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    try:
        initial = None
        if initial_dir and str(initial_dir).strip():
            try:
                initial = str(Path(initial_dir.strip()).expanduser().resolve())
            except OSError:
                initial = None
        path = filedialog.askdirectory(initialdir=initial)
    finally:
        root.destroy()
    if not path:
        return None, "未选择文件夹"
    return path, None


def _resolve_build_save_dir(
    storage_mode: str, custom_raw: Optional[str]
) -> Tuple[Optional[Path], Optional[str]]:
    mode = (storage_mode or "default").strip().lower()
    if mode == "tool":
        mode = "default"
    if mode == "default":
        return TOOL_SAVE_TREE, None
    if mode == "project":
        return PROJECT_SAVE_TREE, None
    if mode == "custom":
        if not custom_raw:
            return None, "自定义存储需填写路径"
        p, err = _parse_custom_storage_path(custom_raw)
        if err:
            return None, err
        if p.exists() and p.is_file():
            return None, "自定义存储路径必须是目录，不能是文件"
        return p, None
    return None, "未知的 storage_mode"


def _resolve_tree_search_dirs(
    tree_dir: str, custom_raw: Optional[str]
) -> Tuple[Optional[List[Path]], Optional[str]]:
    td = (tree_dir or "default").strip().lower()
    if td == "tool":
        td = "default"
    if td == "default":
        return [TOOL_SAVE_TREE], None
    if td == "project":
        return [PROJECT_SAVE_TREE], None
    if td == "custom":
        p, err = _parse_custom_storage_path(custom_raw or "")
        if err:
            return None, err
        if not p.is_dir():
            return None, "自定义路径不是目录或不存在"
        return [p], None
    return None, "未知的 tree_dir"


_LOG_SANITIZE_MAX = 8192


def _redact_secrets(text: Optional[str], api_key: Optional[str] = None) -> str:
    if not text:
        return ""
    s = str(text)[:_LOG_SANITIZE_MAX]
    if api_key and len(api_key) > 6:
        s = s.replace(api_key, "***REDACTED***")
    s = re.sub(r"sk-[A-Za-z0-9_-]{16,}", "***REDACTED***", s)
    s = re.sub(r"(?i)bearer\s+[A-Za-z0-9._\-]+", "Bearer ***REDACTED***", s)
    return s


def _discover_default_tree_in_dir(d: Path) -> Optional[str]:
    if not d.is_dir():
        return None
    for name in ("Onto_Tree.json", "Typo_Tree.json", "LLMTree.auto-p.json"):
        cand = d / name
        if cand.is_file():
            return str(cand)
    for pattern in ("Onto_Tree*.json", "Typo_Tree*.json", "LLMTree*.json"):
        matches = sorted(d.glob(pattern))
        if matches:
            return str(matches[0])
    return None


# 默认树路径（占位；实际以 _ensure_tree_exists 为准）
DEFAULT_TREE_PATH = str(TOOL_SAVE_TREE / "Onto_Tree.json")
FALLBACK_TREE = str(PROJECT_SAVE_TREE / "Onto_Tree.json")


def _ensure_tree_exists(preferred_dirs: Optional[List[Path]] = None) -> str:
    """在首选目录、tool/output/save_tree、仓库 output/save_tree 中查找默认树文件"""
    seen: set = set()
    ordered: List[Path] = []

    def push(d: Path) -> None:
        try:
            r = d.resolve()
        except OSError:
            return
        key = str(r)
        if key not in seen and r.is_dir():
            seen.add(key)
            ordered.append(r)

    if preferred_dirs:
        for d in preferred_dirs:
            push(d)
    push(TOOL_SAVE_TREE)
    push(PROJECT_SAVE_TREE)
    for d in ordered:
        found = _discover_default_tree_in_dir(d)
        if found:
            return found
    for p in [DEFAULT_TREE_PATH, FALLBACK_TREE]:
        if Path(p).exists():
            return p
    return DEFAULT_TREE_PATH


def _fallback_session_title(initial_user_text: str, max_len: int = 48) -> str:
    t = " ".join((initial_user_text or "").split())
    if not t:
        return "Chat"
    if len(t) > max_len:
        return t[: max_len - 1] + "…"
    return t


def _suggest_session_title(
    initial_user_text: str,
    interviewer_reply: Optional[str],
    api_key: str,
    base_url: Optional[str],
    model_name: str,
) -> str:
    fb = _fallback_session_title(initial_user_text)
    reply = (interviewer_reply or "").strip()
    if not reply:
        return fb
    try:
        from openai import OpenAI

        bu = _normalize_base_url(base_url)
        kw: Dict[str, str] = {"api_key": api_key}
        if bu:
            kw["base_url"] = bu
        client = OpenAI(**kw)
        snippet = (
            f"User requirement (first message):\n{initial_user_text.strip()}\n\n"
            f"Assistant first reply:\n{reply[:2000]}"
        )
        resp = client.chat.completions.create(
            model=model_name,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "Give a short conversation title. Output exactly one line: "
                        "3–8 words (English) or about 6–20 characters (Chinese). "
                        "Use the same primary language as the user's first message. "
                        "No quotes around the title."
                    ),
                },
                {"role": "user", "content": snippet},
            ],
            max_tokens=64,
            temperature=0.2,
            timeout=20,
        )
        raw = (resp.choices[0].message.content or "").strip()
        raw = raw.split("\n")[0].strip().strip("\"'")
        if not raw:
            return fb
        if len(raw) > 80:
            raw = raw[:77] + "…"
        return raw
    except Exception:
        return fb


def _load_sessions():
    """从磁盘加载会话（仅 tool/output/sessions；启动前已将旧目录迁移进来）。"""
    global _sessions

    def ingest(dir_path: Path):
        if not dir_path.exists():
            return
        for f in dir_path.glob("*.json"):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
                sid = f.stem
                if sid in _sessions:
                    continue
                entry: Dict[str, Any] = {
                    "conversation_history": data.get("conversation_history", []),
                    "tree_path": data.get("tree_path", ""),
                }
                sh = data.get("shuffle_agent_state")
                if isinstance(sh, dict):
                    entry["shuffle_agent_state"] = sh
                t = data.get("title")
                if isinstance(t, str) and t.strip():
                    entry["title"] = t.strip()
                _sessions[sid] = entry
            except Exception:
                pass

    ingest(SESSIONS_DIR)


def _save_session(session_id: str, conv: list, tree_path: str, output_root: Path):
    """将会话持久化到 output_root/sessions"""
    sessions_dir = output_root / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)
    path = sessions_dir / f"{session_id}.json"
    sess = _sessions.get(session_id) or {}
    title_raw = sess.get("title")
    title = (str(title_raw).strip() if title_raw is not None else "")
    try:
        payload: Dict[str, Any] = {"conversation_history": conv, "tree_path": tree_path}
        if title:
            payload["title"] = title
        sh = sess.get("shuffle_agent_state")
        if isinstance(sh, dict):
            payload["shuffle_agent_state"] = sh
        path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=0),
            encoding="utf-8",
        )
    except Exception:
        pass


def _load_session_payload_from_disk(session_id: str, output_root: Path) -> Optional[dict]:
    path = output_root / "sessions" / f"{session_id}.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        out: Dict[str, Any] = {
            "conversation_history": data.get("conversation_history", []),
            "tree_path": data.get("tree_path", ""),
        }
        t = data.get("title")
        if isinstance(t, str) and t.strip():
            out["title"] = t.strip()
        sh = data.get("shuffle_agent_state")
        if isinstance(sh, dict):
            out["shuffle_agent_state"] = sh
        return out
    except Exception:
        return None


def _resolved_tree_cache_key(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    try:
        return str(Path(s).resolve())
    except OSError:
        return s


def _interviewer_session_cache_key(data: Dict[str, Any], tree_path: str) -> Tuple[str, str, str, str]:
    return (
        _resolved_tree_cache_key(tree_path),
        str(data.get("api_key") or os.environ.get("OPENAI_API_KEY") or ""),
        str((data.get("base_url") or os.environ.get("OPENAI_BASE_URL") or "") or ""),
        str(data.get("model_name") or "gpt-4o"),
    )


def _build_onto_interviewer(data: Dict[str, Any], tree_path: str):
    """新建 OntoagentInterviewer（每会话应复用同一实例以保持树走访状态）。"""
    from Ontoagent.retriever import OntoagentInterviewer

    api_key = data.get("api_key") or os.environ.get("OPENAI_API_KEY")
    base_url_raw = (data.get("base_url") or "").strip() or os.environ.get("OPENAI_BASE_URL")
    model_name = (data.get("model_name") or "gpt-4o").strip()
    return OntoagentInterviewer(
        api_key=api_key,
        model_name=model_name,
        temperature=0.0,
        max_tokens=2048,
        timeout=60.0,
        base_url=base_url_raw
        if base_url_raw
        else "https://api.chatanywhere.tech/v1",
        fixed_tree_path=tree_path,
        tree_percentage=100.0,
    )


def _invalidate_interviewer_if_tree_changed(sess: Dict[str, Any], new_tree_path: str) -> None:
    prev = _resolved_tree_cache_key(str(sess.get("tree_path") or ""))
    nxt = _resolved_tree_cache_key(new_tree_path)
    if prev and nxt and prev != nxt:
        sess.pop("interviewer", None)
        sess.pop("_interviewer_key", None)
        sess.pop("shuffle_agent_state", None)


def _get_or_create_interviewer(session_id: str, data: Dict[str, Any], tree_path: str):
    sess = _sessions.get(session_id)
    if sess is None:
        sess = {}
        _sessions[session_id] = sess
    _invalidate_interviewer_if_tree_changed(sess, tree_path)
    key = _interviewer_session_cache_key(data, tree_path)
    inv = sess.get("interviewer")
    if inv is not None and sess.get("_interviewer_key") == key:
        return inv

    interviewer = _build_onto_interviewer(data, tree_path)
    blob = sess.get("shuffle_agent_state")
    if isinstance(blob, dict):
        try:
            interviewer.import_tree_runtime_state(blob)
        except Exception:
            pass

    sess["interviewer"] = interviewer
    sess["_interviewer_key"] = key
    return interviewer


def _persist_interviewer_runtime(session_id: str, interviewer: Any) -> None:
    if not session_id or interviewer is None or session_id not in _sessions:
        return
    try:
        blob = interviewer.export_tree_runtime_state()
        if isinstance(blob, dict):
            _sessions[session_id]["shuffle_agent_state"] = blob
    except Exception:
        pass


_migrate_legacy_sessions_into_tool()
_load_sessions()


def _parse_upload_to_jsonl(content: str, filename: str) -> str:
    """
    将上传内容解析为 JSONL 格式。
    支持：1) 每行一个 JSON 对象；2) 每行纯文本作为 instruction；3) 多行文本块
    """
    lines = content.strip().split("\n")
    rows = []
    for i, line in enumerate(lines):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if "instruction" not in obj:
                obj["instruction"] = line
            if "application_type" not in obj:
                obj["application_type"] = "General"
            if "id" not in obj:
                obj["id"] = f"upload_{i+1}"
            rows.append(obj)
        except json.JSONDecodeError:
            rows.append({
                "id": f"upload_{i+1}",
                "instruction": line,
                "application_type": "General",
            })
    return "\n".join(json.dumps(r, ensure_ascii=False) for r in rows)


def _parse_sampling_ratio(raw: Optional[str]) -> Tuple[Optional[float], Optional[str]]:
    """
    解析界面「采样比例」：空表示沿用 CLI 默认 total；
    否则返回 (0,1] 内的系数，用于 sampling_total = round(行数 * 系数)。

    支持：小数比例（如 0.3）、百分数数字（如 30 表示 30%）、带 %（如 30%）。
    """
    s = (raw or "").strip()
    if not s:
        return None, None
    try:
        if s.endswith("%"):
            pct = float(s[:-1].strip())
            if pct <= 0 or pct > 100:
                return None, "采样比例须在 0–100% 之间"
            return pct / 100.0, None
        v = float(s)
        if v <= 0:
            return None, "采样比例须大于 0"
        if v <= 1:
            return v, None
        if v <= 100:
            return v / 100.0, None
        return None, "采样比例不能超过 100（或填写小数如 0.3）"
    except ValueError:
        return None, "无法解析采样比例，请填写数字（如 30、0.3 或 30%）"


@app.route("/")
def index():
    return send_from_directory("static", "index.html")


@app.route("/api/build-tree", methods=["POST"])
def build_tree():
    """上传文本/JSONL 构建 Onto Tree"""
    if "file" not in request.files and "content" not in request.form:
        return jsonify({"error": "请上传文件或提供 content 文本"}), 400

    content = None
    if "file" in request.files:
        f = request.files["file"]
        if f.filename:
            content = f.read().decode("utf-8", errors="replace")
    if "content" in request.form:
        content = request.form["content"]

    if not content or not content.strip():
        return jsonify({"error": "内容为空"}), 400

    try:
        jsonl_content = _parse_upload_to_jsonl(content, "upload")
    except Exception as e:
        return jsonify({"error": f"解析失败: {e}"}), 400

    use_layer2 = request.form.get("use_layer2", "false").lower() == "true"
    use_layer3 = request.form.get("use_layer3", "true").lower() != "false"
    enable_sampling = request.form.get("enable_sampling", "false").lower() == "true"
    sampling_ratio_raw = request.form.get("sampling_ratio")
    tree_name = (request.form.get("tree_name") or "").strip()
    if tree_name:
        tree_name = re.sub(r"[^\w.-]", "", tree_name)
        tree_name = tree_name or "Onto_Tree"
    else:
        tree_name = "Onto_Tree"
    if not tree_name.endswith(".json"):
        tree_name += ".json"

    output_root, tree_read_dir, s_err = _resolve_build_paths_from_form()
    if s_err:
        return jsonify({"error": s_err}), 400
    if output_root is None or tree_read_dir is None:
        return jsonify({"error": "无法解析存储路径"}), 400

    work_dir = output_root / TREE_BUILD_WORK_DIR_NAME
    work_dir.mkdir(parents=True, exist_ok=True)
    tree_read_dir.mkdir(parents=True, exist_ok=True)
    api_key = request.form.get("api_key") or os.environ.get("OPENAI_API_KEY")
    base_url_raw = (request.form.get("base_url") or "").strip() or os.environ.get("OPENAI_BASE_URL")
    model_name = (request.form.get("model") or request.form.get("model_name") or "").strip()

    input_path = str(work_dir / "upload_input.jsonl")
    Path(input_path).write_text(jsonl_content, encoding="utf-8")

    line_count = sum(1 for line in jsonl_content.splitlines() if line.strip())
    if enable_sampling and line_count == 0:
        return jsonify({"error": "采样需要至少一条有效数据"}), 400

    sampled_path = str(work_dir / "train_new.jsonl")
    if not enable_sampling:
        Path(sampled_path).write_text(jsonl_content, encoding="utf-8")

    try:
        tree_output = str(tree_read_dir / tree_name)
        cmd = [
            sys.executable,
            str(_REPO_ROOT / "run_typobuilder.py"),
            "--input", input_path,
            "--sampled-output", sampled_path,
            "--save-dir", str(work_dir),
            "--tree-output", tree_output,
        ]
        if model_name:
            cmd.extend(["--model", model_name])
        if use_layer2:
            cmd.append("--use-layer2")
        else:
            cmd.append("--no-use-layer2")
        if enable_sampling:
            cmd.append("--enable-sampling")
        else:
            cmd.append("--no-enable-sampling")
        if enable_sampling:
            frac, ratio_err = _parse_sampling_ratio(sampling_ratio_raw)
            if ratio_err:
                return jsonify({"error": ratio_err}), 400
            if frac is not None:
                sampling_total = max(1, round(line_count * frac))
                cmd.extend(["--sampling-total", str(sampling_total)])
        if not use_layer3:
            cmd.extend(["--no-use-layer3", "--no-clustering"])

        env = os.environ.copy()
        if api_key:
            env["OPENAI_API_KEY"] = api_key
        if base_url_raw:
            bu = base_url_raw.strip().rstrip("/")
            if not bu.endswith("/v1"):
                bu = bu + "/v1"
            env["OPENAI_BASE_URL"] = bu

        proc = subprocess.run(
            cmd,
            cwd=str(_REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=600,
        )

        if proc.returncode != 0:
            return jsonify({
                "error": "构建失败",
                "stderr": _redact_secrets(proc.stderr, api_key),
                "stdout": _redact_secrets(proc.stdout, api_key),
            }), 500

        if not Path(tree_output).exists():
            return jsonify({"error": "树文件未生成，请检查输出"}), 500

        return jsonify({
            "success": True,
            "tree_path": tree_output,
            "message": "树构建完成",
        })
    except subprocess.TimeoutExpired:
        return jsonify({"error": "构建超时（超过 10 分钟）"}), 500
    except Exception as e:
        return jsonify({"error": _redact_secrets(str(e), api_key)}), 500


@app.route("/api/chat", methods=["POST"])
def chat():
    """Ontoagent 聊天：用户提问/回答，Ontoagent 返回下一个问题"""
    data = request.get_json() or {}
    user_message = (data.get("message") or "").strip()
    session_id = data.get("session_id")

    output_root = _conversation_session_root()

    pref_dirs = _preferred_tree_dirs_from_data(data)
    tree_path = (data.get("tree_path") or "").strip()
    if not tree_path or not Path(tree_path).exists():
        tree_path = _ensure_tree_exists(pref_dirs if pref_dirs else None)

    if not user_message:
        return jsonify({"error": "消息不能为空"}), 400

    api_key = data.get("api_key") or os.environ.get("OPENAI_API_KEY")
    if not api_key:
        return jsonify({"error": "请设置 OPENAI_API_KEY 或传入 api_key"}), 400

    base_url = data.get("base_url") or os.environ.get("OPENAI_BASE_URL")
    model_name = data.get("model_name", "gpt-4o")

    if not Path(tree_path).exists():
        tree_path = _ensure_tree_exists(pref_dirs if pref_dirs else None)

    raw_history = data.get("conversation_history") or []
    if session_id and session_id in _sessions:
        sess = _sessions[session_id]
        conv = sess["conversation_history"]
        req_tp = (data.get("tree_path") or "").strip()
        if req_tp and Path(req_tp).exists():
            tree_path = req_tp
    else:
        loaded = None
        if session_id:
            loaded = _load_session_payload_from_disk(session_id, output_root)
        if loaded:
            _sessions[session_id] = loaded
            conv = loaded["conversation_history"]
            req_tp = (data.get("tree_path") or "").strip()
            lt = (loaded.get("tree_path") or "").strip()
            if req_tp and Path(req_tp).exists():
                tree_path = req_tp
            elif lt and Path(lt).exists():
                tree_path = lt
            else:
                tree_path = _ensure_tree_exists(pref_dirs if pref_dirs else None)
        else:
            session_id = session_id or str(uuid.uuid4())
            conv = [{"role": h.get("role", "user"), "content": (h.get("content") or "").strip()} for h in raw_history if (h.get("content") or "").strip()]
            _sessions[session_id] = {"conversation_history": conv, "tree_path": tree_path}

    conv.append({"role": "user", "content": user_message})

    try:
        interviewer = _get_or_create_interviewer(session_id, data, tree_path)
        response = interviewer.ask_question(conversation_history=conv)

        if response:
            conv.append({"role": "interviewer", "content": response})

        _sessions[session_id]["tree_path"] = tree_path
        _persist_interviewer_runtime(session_id, interviewer)
        _save_session(session_id, conv, tree_path, output_root)

        return jsonify({
            "session_id": session_id,
            "response": response or "",
            "finished": _is_finish(response),
        })
    except Exception as e:
        conv.pop()
        return jsonify({"error": _redact_secrets(str(e), api_key)}), 500


def _is_finish(text: Optional[str]) -> bool:
    if not text:
        return True
    t = (text or "").strip().lower()
    return "user requirements list" in t or "i have gathered enough" in t or "需求列表" in t


@app.route("/api/chat/init", methods=["POST"])
def chat_init():
    """初始化聊天会话，获取 Ontoagent 的第一个问题"""
    data = request.get_json() or {}
    initial_req = (data.get("initial_requirements") or data.get("message") or "").strip()

    output_root = _conversation_session_root()

    pref_dirs = _preferred_tree_dirs_from_data(data)
    tree_path = (data.get("tree_path") or "").strip()
    if not tree_path or not Path(tree_path).exists():
        tree_path = _ensure_tree_exists(pref_dirs if pref_dirs else None)

    if not initial_req:
        return jsonify({"error": "请提供初始需求描述"}), 400

    api_key = data.get("api_key") or os.environ.get("OPENAI_API_KEY")
    if not api_key:
        return jsonify({"error": "请设置 OPENAI_API_KEY 或传入 api_key"}), 400

    base_url = data.get("base_url") or os.environ.get("OPENAI_BASE_URL")
    model_name = data.get("model_name", "gpt-4o")

    if not Path(tree_path).exists():
        tree_path = _ensure_tree_exists(pref_dirs if pref_dirs else None)

    session_id = str(uuid.uuid4())
    conv = [{"role": "user", "content": initial_req}]
    _sessions[session_id] = {"conversation_history": conv, "tree_path": tree_path}

    try:
        interviewer = _get_or_create_interviewer(session_id, data, tree_path)
        response = interviewer.ask_question(conversation_history=conv)

        if response:
            conv.append({"role": "interviewer", "content": response})

        chat_title = _suggest_session_title(
            initial_req, response, api_key, base_url, model_name
        )
        _sessions[session_id]["title"] = chat_title
        _sessions[session_id]["tree_path"] = tree_path
        _persist_interviewer_runtime(session_id, interviewer)
        _save_session(session_id, conv, tree_path, output_root)

        return jsonify({
            "session_id": session_id,
            "response": response or "",
            "finished": _is_finish(response),
            "chat_title": chat_title,
        })
    except Exception as e:
        return jsonify({"error": _redact_secrets(str(e), api_key)}), 500


def _normalize_base_url(url: Optional[str]) -> Optional[str]:
    if not url or not str(url).strip():
        return None
    url = str(url).strip().rstrip("/")
    if not url.endswith("/v1"):
        url = url + "/v1"
    return url


@app.route("/api/ui-chats", methods=["GET"])
def get_ui_chats():
    """侧边栏多会话列表，固定读写 tool/output/ui_chats.json。"""
    TOOL_OUTPUT.mkdir(parents=True, exist_ok=True)
    if not UI_CHATS_FILE.is_file():
        return jsonify({"chats": []})
    try:
        payload = json.loads(UI_CHATS_FILE.read_text(encoding="utf-8"))
        chats = payload.get("chats")
        if not isinstance(chats, list):
            chats = []
        return jsonify({"chats": chats})
    except Exception:
        return jsonify({"chats": []})


@app.route("/api/ui-chats", methods=["POST"])
def save_ui_chats():
    data = request.get_json() or {}
    chats = data.get("chats")
    if not isinstance(chats, list):
        return jsonify({"error": "chats 必须为数组"}), 400
    raw = json.dumps({"chats": chats}, ensure_ascii=False, indent=0)
    if len(raw.encode("utf-8")) > 12 * 1024 * 1024:
        return jsonify({"error": "对话列表过大"}), 400
    try:
        TOOL_OUTPUT.mkdir(parents=True, exist_ok=True)
        UI_CHATS_FILE.write_text(raw, encoding="utf-8")
    except OSError as e:
        return jsonify({"error": str(e)}), 500
    return jsonify({"ok": True})


@app.route("/api/settings-defaults", methods=["GET"])
def settings_defaults():
    proj_out = _REPO_ROOT / "output"
    return jsonify({
        "output_root": _path_for_settings_display(TOOL_OUTPUT),
        "tree_read_dir": _path_for_settings_display(TOOL_SAVE_TREE),
        "project_output_root": _path_for_settings_display(proj_out),
        "project_tree_read_dir": _path_for_settings_display(PROJECT_SAVE_TREE),
    })


def _browse_no_folder_chosen(error_message: Optional[str]) -> bool:
    """用户在系统对话框取消/未选择时，避免当作 400 错误。"""
    if not error_message or not str(error_message).strip():
        return False
    s = str(error_message).strip()
    return "未选择文件夹" in s


@app.route("/api/browse-folder", methods=["POST"])
def browse_folder():
    data = request.get_json() or {}
    initial = (data.get("initial_dir") or "").strip()
    picked, err = _pick_folder_dialog(initial or None)
    if err:
        if _browse_no_folder_chosen(err):
            return jsonify({"cancelled": True}), 200
        return jsonify({"error": err}), 400
    p, perr = _parse_storage_dir(picked, must_exist=True)
    if perr or not p:
        return jsonify({"error": perr or "路径无效"}), 400
    return jsonify({"path": _path_for_settings_display(p)})


@app.route("/api/test-api", methods=["POST"])
def test_api():
    """Test if API key and base_url are valid"""
    data = request.get_json() or {}
    api_key = (data.get("api_key") or "").strip()
    base_url = _normalize_base_url(data.get("base_url"))
    model = (data.get("model") or data.get("model_name") or "gpt-4o").strip() or "gpt-4o"

    if not api_key:
        return jsonify({"ok": False, "error": "API key is required"}), 400

    try:
        from openai import OpenAI

        kw = {"api_key": api_key}
        if base_url:
            kw["base_url"] = base_url
        client = OpenAI(**kw)
        resp = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": "Reply with OK"}],
            max_tokens=10,
            timeout=15,
        )
        text = (resp.choices[0].message.content or "").strip()
        return jsonify({"ok": True, "message": "Connection successful", "response": text[:50]})
    except Exception as e:
        return jsonify({"ok": False, "error": _redact_secrets(str(e), api_key)}), 200


@app.route("/api/trees", methods=["GET"])
def list_trees():
    """列出可用的树文件。path= 绝对目录优先生效；否则 tree_dir: default | project | custom"""
    path_arg = request.args.get("path", "").strip()
    if path_arg:
        d, err = _parse_storage_dir(path_arg, must_exist=False)
        if err or not d:
            return jsonify({"error": err or "路径无效", "trees": []}), 400
        dirs = [d]
    else:
        tree_dir = request.args.get("tree_dir", "default").strip().lower()
        custom_path_arg = request.args.get("custom_path", "").strip()
        dirs, err = _resolve_tree_search_dirs(tree_dir, custom_path_arg or None)
        if err:
            return jsonify({"error": err, "trees": []}), 400

    trees = []
    seen_paths: set = set()
    for d in dirs or []:
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.json"), key=lambda p: p.name.lower()):
            if not f.is_file():
                continue
            try:
                key = str(f.resolve())
            except OSError:
                key = str(f)
            if key in seen_paths:
                continue
            seen_paths.add(key)
            trees.append({"path": key, "name": f.name})
    if not trees:
        trees.append({"path": DEFAULT_TREE_PATH, "name": "未找到树文件"})
    return jsonify({"trees": trees})


@app.route("/api/tree-json", methods=["GET"])
def get_tree_json():
    """读取需求树 JSON 文件；path 须解析后在允许根目录内。"""
    raw = (request.args.get("path") or "").strip()
    if not raw:
        return jsonify({"error": "缺少 path 参数"}), 400
    try:
        p = Path(raw).expanduser().resolve()
    except OSError as e:
        return jsonify({"error": f"路径无效: {e}"}), 400
    if not _is_under_allowed_root(p):
        return jsonify({"error": "路径必须在工具目录、项目目录或用户主目录下"}), 400
    if not p.is_file():
        return jsonify({"error": "文件不存在或不是普通文件"}), 400
    if p.suffix.lower() != ".json":
        return jsonify({"error": "仅支持 .json 文件"}), 400
    try:
        text = p.read_text(encoding="utf-8")
        data = json.loads(text)
    except json.JSONDecodeError as e:
        return jsonify({"error": f"JSON 解析失败: {e}"}), 400
    except OSError as e:
        return jsonify({"error": f"读取失败: {e}"}), 400
    return jsonify({"tree": data})


if __name__ == "__main__":
    # debug 下 Flask 默认 use_reloader=True，会监视整个解释器能看见的源码树；构建树会长时间跑子进程并常改动仓库文件，
    # watchdog 一触发热重载就会把正在执行的 POST（如 /api/build-tree）掐断，浏览器侧即 Failed to fetch。
    _debug = os.environ.get("FLASK_DEBUG", "1").strip().lower() in ("1", "true", "yes")
    _reload = os.environ.get("FLASK_USE_RELOADER", "").strip().lower() in ("1", "true", "yes")
    app.run(host="0.0.0.0", port=5000, debug=_debug, threaded=True, use_reloader=_reload)
