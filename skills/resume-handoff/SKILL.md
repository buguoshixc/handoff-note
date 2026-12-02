---
name: resume-handoff
description: >-
  Load .agents/handoff.md, check for Git branch and workspace drift since the
  note was written, confirm progress with the user in three sentences, and
  resume execution without repeating rejected approaches. Use when the user runs
  /resume-handoff or asks to continue work from a prior session.
---

# Resume Handoff

Resume work cleanly in a fresh session from `.agents/handoff.md`, verifying Git
state before touching any files or running commands.

## Procedure

### 1. Load Note & Check Git Drift

Locate the bundled helper script at `../../scripts/handoff-helper.mjs` relative
to this `SKILL.md` file (i.e. `<plugin-root>/scripts/handoff-helper.mjs`) and
run:

```bash
node <plugin-root>/scripts/handoff-helper.mjs check --cwd <project-root>
```

Inspect the returned JSON:

- **`exists: false`**: Tell the user no active `.agents/handoff.md` was found.
  If `recentArchives` is non-empty, list the recent filenames in
  `.agents/handoff-archive/` and ask if they want to inspect one. Stop here.
- **`valid: false`**: Warn which required sections or frontmatter fields are
  missing (`missingSections`), show what was recovered, and confirm before
  proceeding.
- **`drift`**: Review `hasDrift`, `branchChanged`, `headChanged`,
  `commitsSince`, `newDirtyFiles`, and `resolvedDirtyFiles`.

### 2. Internalize Guardrails First

Read all 5 sections in `sections` (or `raw`) carefully. Treat every item under
**Confirmed Decisions & Rejected Approaches** as binding context:

- **Never retry a rejected approach** unless the user explicitly asks to revisit
  it with new evidence.
- Verify any mentioned blockers before running downstream commands.

### 3. Confirm Progress in 3 Sentences

Respond to the user in their conversation language with **exactly 3 concise
sentences**:

1. **Goal & state**: Summarize the current goal and handoff timestamp/status.
2. **Drift & guardrails**: Report the Git branch/workspace drift check result
   (clean match vs. specific changes) and acknowledge the key rejected
   approach(es) you will avoid repeating.
3. **Next first action**: State the exact first action from the handoff note
   that you are about to execute.

**Execution rule**:
- If `drift.hasDrift` is `true` with significant divergence (e.g., branch
  changed or unexpected dirty files) **or** the next first action is destructive
  (e.g., force push, file deletion, database reset), pause after the 3-sentence
  summary for user confirmation.
- Otherwise, mark the note as `resumed` and proceed directly into the Next First
  Action.

### 4. Mark Handoff as Resumed

Once resuming begins, update the frontmatter state so future startup checks know
work is in progress (while keeping the note intact in case this session is also
interrupted):

```bash
node <plugin-root>/scripts/handoff-helper.mjs mark --status resumed --cwd <project-root>
```

### 5. Archive When Done or Dismissed

When the resumed task is completely finished—or if the user says they no longer
need the handoff note—archive it cleanly so subsequent sessions stay silent:

```bash
node <plugin-root>/scripts/handoff-helper.mjs archive --reason completed --cwd <project-root>
```

Use `--reason dismissed` if the user abandons the handoff without finishing it.
