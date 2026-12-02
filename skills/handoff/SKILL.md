---
name: handoff
description: >-
  Distill the current session into a structured one-page handoff note at
  .agents/handoff.md with confirmed decisions, rejected approaches, git-verified
  modified files, blockers, and the next concrete action. Use when the user runs
  /handoff, prepares to compact context, pauses a long task, or switches to a
  fresh conversation.
---

# Handoff

Save the essential state of the current session into `.agents/handoff.md` so a
brand-new, zero-context session can resume immediately without repeating dead
ends or re-discovering project decisions.

## Procedure

### 1. Distill the 5 Mandatory Sections

Write the handoff content in the **same language as the user's current
conversation** (for example, Chinese if the user is conversing in Chinese, or
English otherwise). Keep the note concise, scannable, and concrete—one page, not
a chat transcript.

Prepare all 5 required sections:

1. **Current Goal** (`goal`): What the user is trying to accomplish and what
   "done" looks like.
2. **Confirmed Decisions & Rejected Approaches** (`confirmedDecisions` and
   `rejectedApproaches`, or `decisions`):
   - **Confirmed decisions**: Architectural choices, constraints, and user
     preferences already agreed on.
   - **Rejected approaches**: Every path, library, hypothesis, or fix that was
     tried or ruled out—and **explicitly why** it failed or was rejected so the
     next session never repeats the same mistake.
3. **Modified Files** (`modifiedFiles`): Array of `{ "path": "...", "note": "..." }`
   entries describing files you edited or created during this session. The helper
   script automatically cross-checks this list against `git status`.
4. **Open Blockers** (`blockers`): Unresolved errors, failing tests, missing
   credentials, or open user questions. Use `"None"` (or `"无"`) when clear.
5. **Next First Action** (`nextAction`): The exact single command, file edit, or
   verification step the next session should execute first.

### 2. Write Atomically via `handoff-helper.mjs`

Locate the bundled helper script at `../../scripts/handoff-helper.mjs` relative
to this `SKILL.md` file (i.e. `<plugin-root>/scripts/handoff-helper.mjs`).

Pipe a JSON payload into `write`:

```bash
node <plugin-root>/scripts/handoff-helper.mjs write --cwd <project-root> <<'EOF'
{
  "title": "Short descriptive title",
  "language": "en",
  "goal": "Concrete task goal and acceptance criteria.",
  "confirmedDecisions": [
    "Use built-in node:test with zero external dependencies."
  ],
  "rejectedApproaches": [
    {
      "approach": "Storing handoff history in SQLite",
      "reason": "Violates the single-file, human-readable, zero-dependency constraint."
    }
  ],
  "modifiedFiles": [
    {
      "path": "src/example.mjs",
      "note": "Implemented retry backoff"
    }
  ],
  "blockers": "None",
  "nextAction": "Run `npm test` and fix the remaining edge case in `test/retry.test.mjs`."
}
EOF
```

On Windows PowerShell, you can pass `--payload` or pipe JSON via stdin, or write
a temporary JSON file and pass `--input <temp-json>` (deleting the temp file
afterward).

What `handoff-helper.mjs write` handles automatically:

- **Safe rotation**: If `.agents/handoff.md` already exists, it is archived into
  `.agents/handoff-archive/<YYYYMMDD-HHMMSS>-<slug>.md` before writing the new
  note.
- **Git snapshot & cross-check**: Captures `branch`, `HEAD`, and dirty files
  (excluding `.agents/handoff.md` and `.agents/handoff-archive/`). Dirty files
  missed in `modifiedFiles` are auto-added with `[git-unmentioned: <status>]`;
  mentioned paths that are clean/committed are tagged `[clean/committed]`.
  Non-Git directories degrade gracefully without failing.
- **Atomic write & status**: Writes YAML frontmatter (`status: active`) and the
  5 canonical sections atomically.
- **No silent `.gitignore` edits**: Reports `gitignoreWarning` if
  `.agents/handoff.md` is not ignored by Git, without modifying `.gitignore`.

### 3. Report Back to the User

Confirm concisely in the user's conversation language:

- Saved path (`.agents/handoff.md`) and archive path if an older note was
  rotated.
- Any `reconciliation.addedFromGit` files automatically caught from `git status`.
- The optional `.gitignore` note if `gitignoreWarning` is non-null (remind the
  user they can ignore or share the file as they prefer).
- Tell the user they can start a fresh session and run `/resume-handoff` (or
  accept the automatic session-start prompt) to pick up immediately.
