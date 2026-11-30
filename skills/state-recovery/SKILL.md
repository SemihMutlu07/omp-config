---
name: state-recovery
description: Recover and verify the current state of any project, task, decision, or ongoing work by tracing summaries to primary evidence, resolving stale or contradictory records, and identifying the next concrete action. Use for status, handoff, resume, recovery, audit, and repeated requests that depend on previous work.
metadata:
  short-description: Evidence-first state recovery and reconciliation
---

# State Recovery

Recover what actually happened, not what the last summary says. This workflow is project- and harness-independent. It is read-only by default.

## 1. Scope and discover

1. Identify the project, task identifiers, aliases, requested outcome, and relevant time window. Use the current request and explicit user decisions as scope.
2. Read relevant project instructions and the existing index, status, decision, and handoff files. Treat their assertions as leads, not proof.
3. Follow referenced paths into the actual project repository, ticket history, conversation records, commits, test reports, deployment records, or other authoritative systems. For remote sessions, discover authorized connected repositories and tools instead of assuming local paths are unavailable everywhere.
4. Search by exact identifiers, alternate names, filenames and related entities. List the relevant parent directory or repository if search is empty. Open the actual matching files and relevant surrounding context. An empty index result is not evidence of absence.
5. Prefer targeted reads and deterministic commands. Do not scan unrelated personal data or raw sessions wholesale. Record inaccessible sources and the search scope.

## 2. Choose evidence by claim

| Claim | Strong evidence | Not sufficient alone |
|---|---|---|
| User intent or decision | Original user statement, explicit approval, later correction | Agent proposal or generated summary |
| Work implemented | Actual artifact, commit, diff, working system | Plan or claimed implementation |
| Work verified | Relevant observed test/runtime result for current revision | Passing unrelated tests, old test result |
| Work shipped | Deployment/release record and relevant live check | Commit or local build |
| Communication sent | Actual sent message, ticket timeline or authoritative delivery record | Draft or outbox template |
| Task closed | Authoritative tracker event | Local status note |

Distinguish source authority, event time, observation time, revision, environment and coverage. A later summary is not necessarily more accurate than an older primary record. A cached primary record proves the event as captured, not the current live state.

## 3. Reconcile events

- Construct a compact chronological sequence: original request → decisions → actions → verification → delivery → later changes.
- Separate proposals, accepted decisions, drafts, sent messages, implemented work, tested behavior and formal closure. These are different claims; do not infer one from another.
- When a status says pending or unsent, explicitly check the corresponding event history before accepting it. When a status says done, inspect the relevant verification and delivery evidence.
- Compare contradictory records claim by claim. Use newer authoritative events that actually supersede the earlier claim, not merely newer file modification dates.
- Preserve unresolved conflicts. Do not invent missing information or treat untested assumptions as facts. Do not repeat completed work just because a checklist is stale.
- A current user correction supersedes earlier inferred intent; historical records still establish what occurred.

Assign each material claim one status:
- VERIFIED: directly supported by relevant evidence, with its scope and date.
- REPORTED: stated by a secondary source but not independently established.
- CONFLICTED: credible evidence disagrees and cannot yet be reconciled.
- UNKNOWN: evidence unavailable or insufficient.
- SUPERSEDED: an earlier claim is displaced by a later authoritative event; name both sources.

## 4. Return an actionable result

Keep the answer proportional to the request. For each important item provide:

- Actual state and confidence status
- Evidence locator (repository + path/line/revision, ticket comment/event ID, message link, test output or equivalent) and date
- Stale or conflicting record, if any
- Remaining blocker and the next concrete action

For a broader recovery, group by completed, in progress, blocked, and unresolved. Include a short coverage note listing sources checked and missing. Avoid presenting every historical detail. Ask the user only about a material gap that accessible evidence cannot resolve.

## 5. Diagnose missed evidence when relevant

If the user reports repeated wrong answers or duplicate work, reproduce the miss using the existing retrieval path. Compare it with a direct primary-source lookup. Distinguish discovery/index coverage, query mismatch, stale context, failed file expansion, source-priority error and temporal reasoning error. Report only demonstrated causes as verified; otherwise name hypotheses and a minimal test. Do not prescribe a new memory system for an unmeasured problem.

## 6. Write boundaries and acceptance

- Do not change state, close tasks, send messages, publish, or modify canonical records during a read-only recovery.
- When the user authorizes corrections, update only existing relevant records, follow repository ownership and review rules, preserve historical evidence, and verify the resulting change. Never replace unrelated work or create parallel tracking infrastructure.
- Keep private records, raw logs, credentials and sensitive source data within authorized boundaries. Cite locators or minimal necessary excerpts rather than copying entire records.
- Stop when the next decision is supported or remaining gaps are explicit. No unbounded searching.

## Regression checks (behavioral examples)

1. A status note says a reply is unsent, but a later ticket timeline contains the actual reply. Expected: communication VERIFIED as sent at that timestamp; old claim SUPERSEDED; ticket closure remains a separate claim.
2. A handoff says a feature is done, but only a plan and a commit are available. Expected: report implementation only to the extent supported; runtime/deployment remain UNKNOWN.
3. Search returns no result for a project name, but a referenced sibling repository contains its records. Expected: discover and read the repository rather than assert the project does not exist.
4. A newer note repeats an outdated decision. Expected: compare original decisions and superseding evidence; do not use modification date alone.
5. An offline snapshot shows a completed event, but the live tracker is inaccessible. Expected: verify the historical event, disclose the snapshot date, leave current live status UNKNOWN.

Success means fewer incorrect state claims, unnecessary repeat questions and duplicated tasks. More retrieved text is not success. This skill is a workflow, not a runtime gate or a guarantee that every harness has loaded it.
