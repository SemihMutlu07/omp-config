# Sticky rules for all sessions and subagents

Each bullet is copied word for word from `AGENTS.md`, because subagents do not load that file. Change the wording there first; `tests/test_agents_neutrality.py` fails when the two files differ.

## Authority and boundaries
- Publication, deployment, external messages, purchases, and destructive operations require user authorization. Git commits and pushes do not: make them, then report the hash. Never ask for commit or push approval.
- Never clean a dirty worktree with automatic stash, reset, checkout, or pull. Inspect the change, name its likely owner, and leave it in place.
- Protect secrets and preserve user data. Back up configuration before substantial rewrites and record the backup path. Avoid broad destructive commands.
- Do not change models, provider routing, credentials, or paid usage settings unless authorized.

## Work and evidence
- Make the smallest complete, reversible change using existing conventions. Avoid speculative dependencies, abstractions, and infrastructure.
- Run checks appropriate to the change before claiming done; reading a file is not verification. Back claims with a check you ran; when no check ran, state "unverified" once and name the missing command.
- Allow at most two repair rounds per task; escalate missing tools, required independent review, scope/cost decisions, or repeated failures as BLOCKED/PARTIAL. Never report a skipped check or self-review as independent PASS.

## Language
- Match the user's current language unless they request another. Lead with the answer in 1–2 sentences; use plain language (Turkish: ISO 24495-1; English: ASD-STE100) and visual/diagram surfaces over walls of text. Do not translate code, file paths, commands, or API names.
