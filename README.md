# Ontoagent ASE Tool

A toolkit for **requirements elicitation**: build and upload ontology trees in the browser, hold multi-turn clarification chats with an agent; on the command line, batch-build trees (TypoBuilder) and optionally run Comp3-style evaluation on ReqElicitGym.

## Components

| Component | Description |
|-----------|-------------|
| **Web Tool** | `tool/app.py`: Flask app with UI in `tool/static/`—tree building, sessions, multi-chat sidebar. API key and base URL come from environment variables or the UI (never commit real secrets). |
| **TypoBuilder** | `run_typobuilder.py`: samples from JSONL and calls `Ontoagent` to build a Typo tree; default output is `output/save_tree/` at the repo root (same subprocess the web app uses for “build tree”). |
| **Ontoagent** | Tree construction, clarification interviewer (`Ontoagent.retriever`), prompts, and data. |
| **ReqElicitGym** | Environment and `model_call` helpers; `data/test.json` is the task set for batch Comp3-style runs. |
| **Comp3 CLI** | `tool/run_comp3.py`: runs evaluation on ReqElicitGym and writes conversation and metrics JSON. |

## Requirements

- Python 3.8 / 3.9 / 3.10+ recommended
- An **OpenAI-compatible** Chat Completions API you can reach from this machine

## Install

From the **repository root**:

```bash
pip install -r requirements.txt
```

Optional: for local embedding-based clustering in tree building, install `sentence-transformers` and/or `hdbscan` (see optional branches in `Ontoagent/typo_builder.py`).

## API configuration (do not commit secrets)

Prefer environment variables:

```bash
# Windows PowerShell
$env:OPENAI_API_KEY = "your-key"
$env:OPENAI_BASE_URL = "https://your-compatible-endpoint/v1"   # optional

# Linux / macOS
export OPENAI_API_KEY="your-key"
export OPENAI_BASE_URL="https://your-compatible-endpoint/v1"
```

The web UI can also accept `api_key` / `base_url` for local debugging only—do not paste real keys into the repo or share screenshots of them.

## Run the web tool

**Linux / macOS / Git Bash:**

```bash
bash tool/run.sh
```

**Windows (from repo root):**

```powershell
$env:PYTHONPATH = "$PWD"
python -m tool.app
```

Open the URL printed in the terminal (typically `http://127.0.0.1:5000`).

### Custom storage paths

The UI can set an output root and related paths. The server only allows paths under the tool directory, this repository root, or the current user’s home directory (see `_allowed_path_roots` in `tool/app.py`).

## TypoBuilder (CLI)

From the repo root:

```bash
python run_typobuilder.py --help
```

Typical options: input JSONL, `--save-dir`, `--model`, etc. Defaults resolve relative to the repo root (e.g. `Ontoagent/data/train.jsonl`).

## Comp3 evaluation (CLI)

From the repo root (with `OPENAI_API_KEY` set):

```bash
python tool/run_comp3.py --help
```

Supports `--mode top3|sample|full`, etc. Outputs default to `output/conversation/` and `output/metrics/` (created if missing).

## Example ontology tree

Use `examples/sample-Tree.json` as a starting point. Trees you generate locally can live under `output/save_tree/` or `tool/output/save_tree/` depending on UI settings.

## About `tool/output`

This folder may contain JSON/JSONL artifacts, sessions, and intermediates from local runs. Before pushing to a **public** remote, review and remove or redact anything you do not want published (absolute paths, chat transcripts, etc.); see `PRIVACY_SCAN.md`.

## License and citation

Check licenses and citation requirements for dependencies, ReqElicitGym, and any upstream papers. For Comp3, see the paper and GitHub links in the header comment of `tool/run_comp3.py`.
