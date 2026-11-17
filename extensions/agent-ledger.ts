// omp extension: a local, per-session ledger for the Tern Kokpit.
//
// It records three things, all on this machine only (never sent anywhere):
//   1. What reached the provider: per request, the byte size of each context part (system prompt,
//      project instructions, tool definitions, user prompts, Kasa reference data, harness notices,
//      compaction summaries, assistant text, tool calls/results), and whether the Kasa block the
//      kasa-context extension built is really in the payload.
//   2. Run evidence: the user's intent, file edits, check commands (tests, type checks, lint) with their
//      exit result, and the agent's own end-of-turn claim.
//   3. A verdict per turn that keeps a claim apart from proof: RUNNING, REPORTED_DONE, VERIFIED,
//      FAILED or BLOCKED. An agent's "done" never becomes VERIFIED without a passing check that ran
//      after its last edit.
//
// Files: $XDG_STATE_HOME/omp-cockpit/ledger/<session-id>.jsonl (events) and <session-id>.json (current
// status). The last provider payload is kept, secrets masked, in <session-id>.last-request.json (mode 0600)
// so the Kokpit can show the real text of each part on demand.
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const MAX_BYTES = 4 * 1024 * 1024;

export function ledgerDir(env: NodeJS.ProcessEnv = process.env): string {
	const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(state, "omp-cockpit", "ledger");
}

// ---------------------------------------------------------------- masking

const SECRET_PATTERNS: RegExp[] = [
	/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/g,
	/\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/((?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

export function mask(text: string): string {
	let out = text;
	for (const re of SECRET_PATTERNS) {
		out = out.replace(re, (match, prefix) => (typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}«masked»` : "«masked»"));
	}
	return out;
}

// ---------------------------------------------------------------- context parts

export type Part =
	| "system"
	| "instructions"
	| "tools"
	| "user"
	| "kasa"
	| "notice"
	| "snippet"
	| "compaction"
	| "assistant"
	| "tool_call"
	| "tool_result"
	| "other";

export const KASA_MARKERS = ["Kasa reference data — local vault", "Kasa session start", "Kasa automatic reference lookup is unavailable"];

/** The part a user-role text belongs to, from markers the injecting code writes. */
export function classifyUserText(text: string): Part {
	const head = text.trimStart().slice(0, 400);
	if (KASA_MARKERS.some((m) => head.includes(m))) return "kasa";
	if (/^<(system-reminder|system-notice|system-interrupt|glyph-tokens)/.test(head)) return "notice";
	if (/^<(attachment|skill|prompt-snippet)/.test(head) || head.startsWith("[IMPORTANT: User invoked")) return "snippet";
	if (/compact(ed|ion) summary|summary of (the )?(earlier|previous) conversation|<summary>/i.test(head)) return "compaction";
	return "user";
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

type Sizes = Partial<Record<Part, number>>;

function add(sizes: Sizes, part: Part, n: number) {
	if (n > 0) sizes[part] = (sizes[part] ?? 0) + n;
}

function textOfBlock(block: unknown): string {
	if (typeof block === "string") return block;
	if (!block || typeof block !== "object") return "";
	const b = block as Record<string, unknown>;
	if (typeof b.text === "string") return b.text;
	if (typeof b.content === "string") return b.content;
	if (Array.isArray(b.content)) return b.content.map(textOfBlock).join("\n");
	return "";
}

/** Splits the system prompt into project instructions (AGENTS.md and context files) and the rest. */
function systemSizes(text: string, sizes: Sizes) {
	let instructions = 0;
	const re = /<file path="[^"]*">[\s\S]*?<\/file>|<repo-rules>[\s\S]*?<\/repo-rules>|## User Instructions[\s\S]*$/g;
	for (const m of text.matchAll(re)) instructions += bytes(m[0]);
	add(sizes, "instructions", instructions);
	add(sizes, "system", Math.max(0, bytes(text) - instructions));
}

function messageSizes(role: string, content: unknown, sizes: Sizes) {
	const blocks = Array.isArray(content) ? content : [content];
	for (const block of blocks) {
		const type = block && typeof block === "object" ? String((block as Record<string, unknown>).type ?? "") : "text";
		if (type === "tool_use" || type === "function_call" || type === "toolCall") {
			add(sizes, "tool_call", bytes(JSON.stringify(block)));
			continue;
		}
		if (type === "tool_result" || type === "function_call_output") {
			add(sizes, "tool_result", bytes(JSON.stringify(block)));
			continue;
		}
		if (type === "thinking" || type === "redacted_thinking" || type === "reasoning") {
			add(sizes, "assistant", bytes(JSON.stringify(block)));
			continue;
		}
		if (type === "image" || type === "input_image") {
			add(sizes, "other", bytes(JSON.stringify(block)));
			continue;
		}
		const text = textOfBlock(block);
		if (role === "system" || role === "developer") systemSizes(text, sizes);
		else if (role === "assistant") add(sizes, "assistant", bytes(text));
		else if (role === "tool") add(sizes, "tool_result", bytes(text));
		else add(sizes, classifyUserText(text), bytes(text));
	}
}

/** Byte size of each context part of a provider payload (Anthropic, OpenAI chat or responses shapes). */
export function payloadSizes(payload: unknown): { sizes: Sizes; total: number; messages: number } {
	const sizes: Sizes = {};
	const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
	if (typeof p.system === "string") systemSizes(p.system, sizes);
	else if (Array.isArray(p.system)) systemSizes(p.system.map(textOfBlock).join("\n"), sizes);
	if (typeof p.instructions === "string") systemSizes(p.instructions, sizes);
	if (Array.isArray(p.tools)) add(sizes, "tools", bytes(JSON.stringify(p.tools)));
	const list = Array.isArray(p.messages) ? p.messages : Array.isArray(p.input) ? p.input : Array.isArray(p.contents) ? p.contents : [];
	for (const m of list) {
		if (!m || typeof m !== "object") continue;
		const msg = m as Record<string, unknown>;
		if (typeof msg.type === "string" && msg.type !== "message") {
			messageSizes("", [msg], sizes);
			continue;
		}
		const role = String(msg.role ?? "user");
		messageSizes(role === "model" ? "assistant" : role, msg.content ?? msg.parts, sizes);
	}
	const total = bytes(JSON.stringify(payload ?? null));
	return { sizes, total, messages: list.length };
}

// ---------------------------------------------------------------- run evidence

/** Commands whose exit code proves or disproves a change: tests, type checks, linters, builds. */
const CHECK = /(^|[\s;&|(])((bun|npm|pnpm|yarn|deno)\s+(run\s+)?(test|check|lint|typecheck|tsc)\b|pytest|python3?\s+-m\s+(pytest|unittest)|cargo\s+(test|check|clippy|build)|go\s+(test|vet|build)|tsc\b|vitest|jest|ruff|mypy|eslint|biome\s+(check|lint|ci)|luau-analyze|selene|make\s+(test|check)|ctest|phpunit|rspec|mix\s+test|gradle\w*\s+test|flutter\s+test|dart\s+test|bash\s+-n|shellcheck)/;

export function isCheckCommand(command: string): boolean {
	return CHECK.test(command);
}

const EXIT = /(?:Command )?exited with code (\d+)|exit code[:= ]+(\d+)/i;

// Output that shows the check did not pass, whatever the exit code (a pipe into `tail` hides it).
const FAIL_OUT = /No module named|command not found|not found: |ModuleNotFoundError|Traceback \(most recent|\b[1-9]\d* (failed|fail|failing|errors?)\b|^FAIL\b|\bFAILED\b|error TS\d+|SyntaxError|panicked at|no tests (ran|found)|\b0 pass(ed)?\b/im;
// Output that shows tests or checks ran and passed.
const PASS_OUT = /\b[1-9]\d* (passed|pass|passing)\b|\bRan \d+ tests?[\s\S]*\bOK\b|^ok\b|test result: ok|All checks passed|Found 0 errors|no issues found|\b0 errors?\b|Success: no issues/im;

export type Result = "pass" | "fail" | "unknown";

/**
 * The result of a check from its exit code and output. A pipe hides the check's own exit code, so a piped
 * command passes only with pass output; failure output always wins.
 */
export function checkResult(command: string, text: string, isError: boolean): { result: Result; exit: number | null } {
	const m = EXIT.exec(text);
	const exit = m ? Number(m[1] ?? m[2]) : isError ? 1 : null;
	if (FAIL_OUT.test(text) || (exit !== null && exit !== 0)) return { result: "fail", exit };
	const piped = /\|(?!\|)/.test(command) && !/pipefail|PIPESTATUS/.test(command);
	if (PASS_OUT.test(text)) return { result: "pass", exit: exit ?? 0 };
	return { result: piped ? "unknown" : "pass", exit: exit ?? 0 };
}

const EDIT_TOOLS = new Set(["edit", "write", "ast_edit", "notebook"]);

export type Verdict = "RUNNING" | "WAITING_FOR_INPUT" | "REPORTED_DONE" | "VERIFIED" | "FAILED" | "BLOCKED";

export type Check = { t: number; cmd: string; exit: number | null; result: Result };

export type Run = {
	intent: string;
	started: number;
	edits: number;
	lastEdit: number;
	checks: Check[];
	files: string[];
};

/**
 * The verdict of a finished turn. Only a passing check after the last edit is proof; an agent's claim
 * alone is REPORTED_DONE. A failing last check is FAILED even when the agent says it is done.
 */
export function verdictOf(run: Run, claim: string): { verdict: Verdict; reason: string; evidence?: Check } {
	if (/\b(BLOCKED|PARTIAL)\b|\bengel(lendi|li)\b/i.test(claim.slice(-1500))) {
		return { verdict: "BLOCKED", reason: "agent reported a blocker" };
	}
	const after = run.checks.filter((c) => c.t >= run.lastEdit && c.result !== "unknown");
	const last = after.at(-1);
	if (last && last.result === "fail") return { verdict: "FAILED", reason: `last check failed (exit ${last.exit ?? "?"})`, evidence: last };
	if (last) return { verdict: "VERIFIED", reason: run.edits ? "a check passed after the last edit" : "a check passed", evidence: last };
	if (run.edits > 0) {
		const before = run.checks.at(-1);
		return {
			verdict: "REPORTED_DONE",
			reason: before ? "files changed after the last check" : "files changed, no check ran",
			evidence: before,
		};
	}
	return { verdict: "REPORTED_DONE", reason: run.checks.length ? "no edits; checks ran" : "answer only, no check ran" };
}

// ---------------------------------------------------------------- extension

type Ctx = {
	cwd?: string;
	agent?: { kind?: string; name?: string };
	model?: { id?: string; provider?: string };
	sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined };
};

function sessionOf(ctx: Ctx): { id: string; file?: string } | null {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		if (!id) return null;
		return { id, file: ctx.sessionManager?.getSessionFile?.() };
	} catch {
		return null;
	}
}

function append(file: string, line: unknown) {
	try {
		if (statSync(file).size > MAX_BYTES) renameSync(file, file.replace(/\.jsonl$/, ".1.jsonl"));
	} catch {
		/* no log yet */
	}
	appendFileSync(file, `${JSON.stringify(line)}\n`);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(textOfBlock).filter(Boolean).join("\n");
}

/** Records one event for the session; kasa-context calls this for its retrieval stage. */
export function record(ctx: Ctx, event: Record<string, unknown>) {
	const s = sessionOf(ctx);
	if (!s) return;
	try {
		const dir = ledgerDir();
		mkdirSync(dir, { recursive: true });
		append(join(dir, `${s.id}.jsonl`), { t: Date.now(), agent: ctx.agent?.kind === "sub" ? ctx.agent.name ?? "sub" : "main", ...event });
	} catch {
		/* the ledger must never break a session */
	}
}

export default function (pi: ExtensionAPI): void {
	const dir = ledgerDir();
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return;
	}
	let run: Run | null = null;
	let verdict: Verdict | null = null;
	let requests = 0;
	let lastKasa: { sha: string; probe: string; paths: string[] } | null = null;
	let mainModel: string | undefined;
	// Verdict reason, claim and the last real request; kept across status writes of the turn.
	let extra: Record<string, unknown> = {};

	const writeStatus = (ctx: Ctx) => {
		const s = sessionOf(ctx);
		if (!s || ctx.agent?.kind === "sub") return;
		try {
			const status = {
				session: s.id,
				file: s.file,
				cwd: ctx.cwd,
				t: Date.now(),
				verdict,
				intent: run?.intent,
				edits: run?.edits ?? 0,
				files: run?.files.slice(-12) ?? [],
				checks: run?.checks.slice(-5) ?? [],
				requests,
				...extra,
			};
			writeFileSync(join(dir, `${s.id}.json`), JSON.stringify(status));
		} catch {
			/* ignore */
		}
	};

	// Every prompt that reaches the model, typed, sent by Tern (TSP) or given on the command line.
	pi.on("before_agent_start", (event: { prompt?: string }, ctx: Ctx) => {
		if (ctx.agent?.kind === "sub") return;
		const text = typeof event?.prompt === "string" ? event.prompt : "";
		if (!text.trim()) return;
		run = { intent: mask(text.slice(0, 600)), started: Date.now(), edits: 0, lastEdit: 0, checks: [], files: [] };
		verdict = "RUNNING";
		mainModel = ctx.model?.id;
		extra = {};
		record(ctx, { k: "intent", text: run.intent });
		writeStatus(ctx);
		return undefined;
	});

	pi.on("tool_result", (event: { toolName?: string; input?: Record<string, unknown>; content?: unknown; isError?: boolean }, ctx: Ctx) => {
		const tool = String(event?.toolName ?? "?");
		if (!run) run = { intent: "", started: Date.now(), edits: 0, lastEdit: 0, checks: [], files: [] };
		if (EDIT_TOOLS.has(tool) && !event.isError) {
			const raw = event.input?.path ?? event.input?.file_path;
			let path = typeof raw === "string" ? raw : "";
			if (!path && typeof event.input?.input === "string") path = /^\[([^\]#\n]+)#[0-9A-Fa-f]{4}\]$/m.exec(event.input.input)?.[1] ?? "";
			run.edits += 1;
			run.lastEdit = Date.now();
			if (path && !run.files.includes(path)) run.files.push(path);
			record(ctx, { k: "edit", tool, path });
		} else if (tool === "bash" || tool === "eval") {
			const cmd = String(event.input?.command ?? event.input?.code ?? "");
			if (isCheckCommand(cmd)) {
				const out = textOf(event.content);
				const check: Check = { t: Date.now(), cmd: mask(cmd.slice(0, 240)), ...checkResult(cmd, out, Boolean(event.isError)) };
				run.checks.push(check);
				record(ctx, { k: "check", ...check, tail: mask(out.slice(-400)) });
			}
		}
		if (ctx.agent?.kind !== "sub") writeStatus(ctx);
		return undefined;
	});

	pi.on("tool_approval_requested", (_e: unknown, ctx: Ctx) => {
		if (ctx.agent?.kind === "sub") return;
		verdict = "WAITING_FOR_INPUT";
		writeStatus(ctx);
	});

	pi.on("agent_end", (event: { messages?: { role?: string; content?: unknown }[] }, ctx: Ctx) => {
		if (ctx.agent?.kind === "sub" || !run) return;
		const last = [...(event?.messages ?? [])].reverse().find((m) => m?.role === "assistant");
		const claim = textOf(last?.content);
		const v = verdictOf(run, claim);
		verdict = v.verdict;
		const claimHead = mask(claim.slice(0, 300));
		record(ctx, { k: "verdict", verdict: v.verdict, reason: v.reason, evidence: v.evidence, claim: claimHead });
		Object.assign(extra, { reason: v.reason, evidence: v.evidence ?? null, claim: claimHead });
		writeStatus(ctx);
	});

	// Stage 1 (extension context): kasa-context reports what it built through this bus event.
	pi.events?.on?.("kasa-context:built", (data: unknown) => {
		const d = (data ?? {}) as { session?: string; agent?: string; sha?: string; probe?: string; paths?: string[] } & Record<string, unknown>;
		lastKasa = d.sha && d.probe ? { sha: d.sha, probe: d.probe, paths: d.paths ?? [] } : null;
		if (!d.session) return;
		try {
			const { session, probe: _probe, ...meta } = d;
			append(join(dir, `${session}.jsonl`), { t: Date.now(), k: "kasa", ...meta });
		} catch {
			/* ignore */
		}
	});

	// Stage 2 (provider): what is really sent.
	pi.on("before_provider_request", (event: { payload?: unknown }, ctx: Ctx) => {
		try {
			const { sizes, total, messages } = payloadSizes(event?.payload);
			const json = JSON.stringify(event?.payload ?? null);
			// Title, handoff and other helper calls run on another model or with almost no tools.
			const aux = (mainModel !== undefined && ctx.model?.id !== mainModel) || (sizes.tools ?? 0) < 2000;
			if (!aux) requests += 1;
			const kasaSent = lastKasa && !aux ? json.includes(JSON.stringify(lastKasa.probe).slice(1, -1)) : null;
			record(ctx, {
				k: "request",
				n: requests,
				aux,
				model: ctx.model ? `${ctx.model.provider ?? ""}/${ctx.model.id ?? ""}` : undefined,
				total,
				messages,
				sizes,
				kasa: lastKasa && !aux ? { sha: lastKasa.sha, paths: lastKasa.paths, sent: kasaSent } : null,
			});
			const s = sessionOf(ctx);
			if (s && ctx.agent?.kind !== "sub" && !aux) {
				const file = join(dir, `${s.id}.last-request.json`);
				writeFileSync(file, mask(json));
				chmodSync(file, 0o600);
				extra.last_request = { t: Date.now(), total, sizes, kasa_sent: kasaSent, kasa_paths: lastKasa?.paths ?? [] };
				writeStatus(ctx);
			}
		} catch {
			/* observation must never change or break the request */
		}
		return undefined;
	});
}
