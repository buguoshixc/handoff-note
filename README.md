<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Handoff Note Logo" />
</p>

<h1 align="center">Handoff Note (<code>handoff-note</code>)</h1>

<p align="center">
  <strong>One-page session handoff for Antigravity &amp; Claude Code — never lose decisions or repeat rejected approaches across fresh sessions.</strong><br/>
  <strong>面向 Antigravity 与 Claude Code 的一页式会话交接插件 —— 压缩上下文或重开会话前自动落盘，新会话秒续跑且不重复踩坑。</strong>
</p>

<p align="center">
  <a href="#english">English</a> · <a href="#中文说明">中文说明</a>
</p>

---

<a id="english"></a>

## English

### Why Handoff Note?

Long coding conversations lose focus as context grows, yet starting a fresh session forces you to re-explain goals, prior decisions, and dead ends you already ruled out.

**Handoff Note** solves this with strict minimalism: before compacting or switching conversations, run `/handoff` to write a single human-readable `.agents/handoff.md` file backed by a live Git snapshot. When you open a new session, a `SessionStart` hook detects the active handoff note and lets you resume cleanly with `/resume-handoff`—checking for Git drift first and enforcing rejected approaches as hard guardrails.

### Scope & Boundaries

**What it does:**
- `/handoff` — Distills the current session into `.agents/handoff.md` with **5 fixed sections**:
  1. Current Goal
  2. Confirmed Decisions & Rejected Approaches (with explicit reasons why each rejected path failed)
  3. Modified Files (automatically cross-checked against `git status`)
  4. Open Blockers
  5. Next First Action
- `/resume-handoff` — Reads `.agents/handoff.md`, checks Git branch/`HEAD`/dirty-file drift against the saved snapshot, confirms progress in **3 concise sentences**, marks the note `resumed`, and continues directly without repeating dead ends.
- **Automatic SessionStart detection** — Native `SessionStart` hooks for both Antigravity (`hooks.json`) and Claude Code (inline in `.claude-plugin/plugin.json`), plus a lightweight `rules/AGENTS.md` fallback.
- **Frontmatter lifecycle & archive rotation** — Tracks `status: active | resumed | completed`; writing a new handoff rotates the prior note into `.agents/handoff-archive/`, and archiving on completion keeps future sessions quiet.
- **Zero external dependencies** — Pure Node.js ESM (`scripts/handoff-helper.mjs`), atomic file writes, graceful non-Git fallback, and never silently edits your `.gitignore`.

**Explicitly out of scope:**
- No vector databases, no local SQLite long-term memory, no cloud sync, and no full chat transcript archival. It stays a single, human-readable Markdown file you can inspect, ignore, or share.

### Installation

#### Antigravity

```bash
# Install from local directory via Antigravity CLI
agy plugin install /path/to/handoff-note

# Or copy/link directly into your workspace or global plugin directory:
# Workspace: .agents/plugins/handoff-note/
# Global:    ~/.gemini/config/plugins/handoff-note/
```

#### Claude Code

```bash
# Load directly for a session
claude --plugin-dir /path/to/handoff-note

# Or validate and install via Claude Code plugin CLI
claude plugin validate /path/to/handoff-note
```

### Lifecycle State Machine

| Action | `.agents/handoff.md` State | Behavior |
| :--- | :--- | :--- |
| `/handoff` | `active` | Archives any existing `.agents/handoff.md` to `.agents/handoff-archive/`, captures Git snapshot, cross-checks modified files, writes atomically. |
| New session starts | `active` or `resumed` | `SessionStart` hook surfaces title, status, and any Git drift warning, offering `/resume-handoff`. |
| `/resume-handoff` | `resumed` | Verifies Git drift, confirms in 3 sentences, respects rejected approaches, marks status `resumed` (retaining file in case of mid-run interruption). |
| Task completed / dismissed | archived (`completed`) | `handoff-helper.mjs archive --reason completed` moves note into `.agents/handoff-archive/`; subsequent new sessions stay silent. |

### Acceptance Walkthrough

1. **Before switching sessions**, run `/handoff`:

```markdown
---
schema_version: 1
status: active
title: "Fix OAuth token refresh race in auth middleware"
language: en
created_at: "2026-12-02T06:40:00.000Z"
updated_at: "2026-12-02T06:40:00.000Z"
git_available: true
branch: fix/oauth-refresh-race
head: a1b2c3d
dirty_count: 2
dirty_files: ["src/auth/refresh.mjs","test/auth-refresh.test.mjs"]
---

## Current Goal

Deduplicate concurrent OAuth token refresh calls so simultaneous 401 responses share a single refresh promise.

## Confirmed Decisions & Rejected Approaches

### Confirmed Decisions
- Keep an in-memory per-account promise map inside `src/auth/refresh.mjs` and clear entries in `finally`.

### Rejected Approaches (Do Not Retry)
- Advisory file lock under `/tmp` — Failed on Windows CI runners and added unnecessary filesystem I/O latency.

## Modified Files

- `src/auth/refresh.mjs` [git: M] — Added single-flight promise deduplication map
- `test/auth-refresh.test.mjs` [git-unmentioned: ??]

## Open Blockers

None

## Next First Action

Run `node --test test/auth-refresh.test.mjs` and add a timeout cleanup assertion for rejected refresh calls.
```

2. **Open a brand-new, zero-context session**:
   - The `SessionStart` hook immediately detects the active handoff note and prompts you to resume.
   - Running `/resume-handoff` checks Git state, replies with a 3-sentence confirmation, avoids retrying the rejected `/tmp` file lock approach, marks the note `resumed`, and directly executes `node --test test/auth-refresh.test.mjs`.

### Development & Validation

```bash
# Run all automated tests (Node 20+ built-in test runner, zero dependencies)
npm test

# Run strict offline plugin validator (Antigravity schema + Claude Code + dual-publish hygiene)
npm run validate

# When Antigravity CLI / Claude CLI are installed locally:
agy plugin validate --strict .
claude plugin validate .
```

---

<a id="中文说明"></a>

## 中文说明

### 为什么需要 Handoff Note？

长会话聊久了容易注意力涣散、上下文超限；但如果直接新开零上下文会话，又得重新解释目标、已确认方案和已经踩过的坑。

**Handoff Note** 坚持极简纪律：在压缩上下文或切换新会话前执行 `/handoff`，把当前会话提炼成一页人可读的 `.agents/handoff.md` 并注入实时 Git 快照；新开会话时由 `SessionStart` Hook 自动探测未完成交接单，一键执行 `/resume-handoff` 即可核对 Git 漂移、牢记已否决方案并直接续跑。

### 功能边界

**做什么：**
- `/handoff`：将当前会话提炼写入 `.agents/handoff.md`，固定包含 **5 个区块**：
  1. 当前目标
  2. 已确认决策与已否决方案（明确记录否决原因，防止新会话重复踩坑）
  3. 已改文件（结合 `git status` 自动交叉核对，自动补齐漏报脏文件并标注状态）
  4. 未解阻塞点
  5. 下次开工的第一条明确动作
- `/resume-handoff`：读取 `.agents/handoff.md`，对比当前 Git 分支、`HEAD` 与工作区状态是否漂移，用 **3 句话** 向用户确认当前进度后直接续跑，并将状态标为 `resumed`。
- **新会话自动识别**：通过 Antigravity 根目录 `hooks.json` 与 Claude Code `.claude-plugin/plugin.json` 内联 `SessionStart` Hook 实现双端原生启动探测，辅以轻量 `rules/AGENTS.md` 兜底。
- **状态机与归档闭环**：Frontmatter 维护 `active` / `resumed` / `completed`；重新 `/handoff` 自动把旧单归档到 `.agents/handoff-archive/`；任务完成后归档，后续新会话不再重复提醒。
- **零外部依赖**：纯 Node.js ESM 脚本（`scripts/handoff-helper.mjs`），原子写入防损坏，非 Git 目录优雅降级，且绝不擅自修改你的 `.gitignore`。

**明确不做：**
- 不引入向量数据库、本地 SQLite 长期记忆、跨设备云同步或全量聊天记录归档——始终坚持单文件、人可读、可直接随 Git 忽略或团队分享。

### 安装方式

#### Antigravity

```bash
# 通过 Antigravity CLI 从本地目录安装
agy plugin install /path/to/handoff-note

# 或手动放入插件目录：
# 工作区级：.agents/plugins/handoff-note/
# 全局级：  ~/.gemini/config/plugins/handoff-note/
```

#### Claude Code

```bash
# 本地目录直接加载
claude --plugin-dir /path/to/handoff-note

# 校验插件结构
claude plugin validate /path/to/handoff-note
```

### 典型验收示例

1. **多轮调试后执行 `/handoff`**，生成 `.agents/handoff.md`（若此前已有旧单则自动归档至 `.agents/handoff-archive/`）：
   - 记录当前目标、已确认方案、明确否决过的方案及失败原因；
   - 自动排除 `.agents/handoff*` 自身，交叉核对 `git status` 并补全 Agent 遗漏的未提交文件；
   - 若 `.agents/handoff.md` 尚未被 `.gitignore` 忽略，仅温馨提示而不篡改 `.gitignore`。
2. **新开零上下文会话**：
   - `SessionStart` Hook 自动检测到 `status: active` 的交接单并提示续跑；
   - 执行 `/resume-handoff` 后，Agent 核对当前分支与工作区是否漂移，用 3 句话确认目标、漂移结果与下一步首条指令，直接开工且绝不重复尝试已否决方案；
   - 任务完成后执行归档（`node ./scripts/handoff-helper.mjs archive --reason completed`），后续新会话恢复安静。

### 本地测试与校验

```bash
# 运行全部自动化测试（零外部依赖，基于 Node 内置 node:test）
npm test

# 运行严格插件规范校验（覆盖 Antigravity 官方 JSON Schema、双发零警告规则与 Claude Code 清单）
npm run validate

# 若本机已安装官方 CLI，可进一步执行：
agy plugin validate --strict .
claude plugin validate .
```

### License

[MIT](./LICENSE)
