# Privacy and secrets scan log (Ontoagent-ASETool)

This note documents pattern matching over the release tree and remediations applied to **local absolute paths** (see below).

## Patterns and results

| Pattern | Result |
|---------|--------|
| Strings resembling `sk-…` API keys | **None found** |
| `AKIA…`, `AIza…`, `ghp_`, `xoxb-`, PEM private-key headers | **None found** |
| Windows local paths (`C:\Users`, `D:\Desktop`, paths containing old clone names, etc.) | Previously present in `treePath` / `tree_path` / `resolved_tree_path` inside `tool/output/ui_chats.json` and `tool/output/sessions/*.json` |

## What was changed

- Those JSON fields were rewritten to **repository-relative paths** (e.g. `tool/output/save_tree/sample-Tree.json`) so your machine’s directory layout is not exposed.
- Session JSON may still contain **user/assistant message bodies** (e.g. requirement text). Remove the relevant `tool/output/sessions/` files or `ui_chats.json` entries before publishing if you do not want that content public.

## Non-secret configuration in code

- Source and docs refer to the **`OPENAI_API_KEY` environment variable** and placeholders; no real keys are embedded.
- URLs such as `https://api.chatanywhere.tech/v1` are **public examples** of third-party OpenAI-compatible gateways, not credentials—you can point `OPENAI_BASE_URL` to any compatible endpoint.

## Before pushing to GitHub

1. Search the tree again for accidental secrets: strings after `sk-`, lines like `OPENAI_API_KEY=...`, and ensure `.env` is not committed.
2. Trim `tool/output/` as needed: build intermediates, `sessions`, large JSONL files, etc. (see README).

**Last scan:** treat this as valid as of your local copy date; re-run these checks after generating new files with the tool.
