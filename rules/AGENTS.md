# Handoff Note Guidelines

- When a `SessionStart` hook message reports an `active` or `resumed` `.agents/handoff.md`, briefly mention its title/goal and any Git drift warning in your reply and offer `/resume-handoff` (or resume right away if the user's prompt already asks to continue previous work).
- If the user asks to continue prior session work and no startup hook message appeared, invoke `/resume-handoff` (or run `scripts/handoff-helper.mjs check`) before editing files or running commands.
- Treat approaches listed as rejected in `.agents/handoff.md` as hard guardrails: do not retry them unless the user explicitly overrides them.
- Never silently edit the user's `.gitignore` when creating or archiving `.agents/handoff.md`.
- Once a resumed handoff task is finished or abandoned, offer to archive `.agents/handoff.md` via `scripts/handoff-helper.mjs archive --reason completed` so new sessions stay quiet.
