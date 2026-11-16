# Sticky rules for all sessions and subagents

Each bullet is copied word for word from `AGENTS.md`, because subagents do not load that file. Change the wording there first; `tests/test_agents_neutrality.py` fails when the two files differ.

## Authority and boundaries
- Publication, deployment, external messages, purchases, and destructive operations require user authorization. Git commits and pushes do not: make them, then report the hash. Never ask for commit or push approval. History and backups are the recovery path.
- Never clean a dirty worktree with automatic stash, reset, checkout, or pull. Inspect the change, name its likely owner, and leave it in place.
- Protect secrets and preserve user data. Back up configuration before substantial rewrites and record the backup path. Avoid broad destructive commands.
- Do not change models, provider routing, credentials, or paid usage settings unless authorized.

## Work and evidence
- Make the smallest complete, reversible change using existing conventions. Avoid speculative dependencies, abstractions, and infrastructure.
- Run checks appropriate to the change. Add or update tests when they meaningfully verify behavior; avoid tests that merely mirror implementation.
- Back claims with a check you ran; show its output or file path only in the cases listed under "Tur kapanışı". When no check ran, state "unverified" once and name the missing command.
- Never report a skipped check or self-review as independent PASS.

## Surface
- When the session runs in Tern, use the native surface in `~/.agents/skills/tern/SKILL.md`. A task list is a board block, not a file opened beside. A diagram is a canvas. A command with a lens stays in that lens. Read live panes from the surface's own state; do not search the disk for open tabs.

## Language
- Match the user's current language unless they request another. Lead with the answer; use plain language and enough detail to make the result understandable.
- Turkish replies use ISO 24495-1 plain language. English text uses ASD-STE100 Simplified Technical English. Do not translate code, file paths, commands, or API names.
