// omp extension: a local, per-session ledger for the Tern Kokpit.
//
// It records three things, all on this machine only (never sent anywhere):
//   1. What reached the provider hook: per request, the byte size of each context part, and whether
//      the Kasa block is in that payload. This is not proof the provider received or answered it.
//   2. Run evidence: the user's intent, file edits, check commands, and the agent's own claim.
//   3. A verdict per turn: RUNNING, REPORTED_DONE, VERIFIED, FAILED or BLOCKED.
//
// VERIFIED is not whole acceptance. It means one recognized check completed with structured exit 0
// after the last edit and after any later shell or eval side effect, and no unresolved fail or
// unknown remains for another command and working directory. Echoed runner names, quoted arguments,
// `|| true`, pipes, background start notices, and stdout text that mentions an exit code are not
// proof. If execution cannot be shown, the result stays unverified.
//
// Files: $XDG_STATE_HOME/omp-cockpit/ledger/<session-id>.jsonl (events) and <session-id>.json (current
// status). The last provider-hook payload is kept, values redacted before JSON is written, in
// <session-id>.last-request.json (mode 0600). Directory mode is 0700.
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const MAX_BYTES = 4 * 1024 * 1024;

export const VERIFICATION_SCOPE =
	"Passing command evidence is not whole acceptance. VERIFIED only means that same command and cwd completed with structured exit 0 after the last edit and after later shell/eval side effects, and no unresolved fail or unknown remains.";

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

const BEARER = /\b((?:authorization\s*:\s*)?bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const SECRET_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|credential)$/i;

export function mask(text: string): string {
	let out = text;
	for (const re of SECRET_PATTERNS) {
		re.lastIndex = 0;
		out = out.replace(re, (match, prefix) => (typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}«masked»` : "«masked»"));
	}
	BEARER.lastIndex = 0;
	return out.replace(BEARER, (_match, prefix: string) => `${prefix}«masked»`);
}

/** Redact secret values in the object graph. Call this before JSON.stringify. */
export function redact(value: unknown): unknown {
	if (typeof value === "string") return mask(value);
	if (Array.isArray(value)) return value.map(redact);
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		out[key] = SECRET_KEY.test(key) ? "«masked»" : redact(child);
	}
	return out;
}

export function redactedPayload(payload: unknown): string {
	return JSON.stringify(redact(payload ?? null));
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

type Scanned = { parts: string[]; ops: string[] };

/**
 * Splits a command on unquoted operators so a runner name can be told from an argument.
 * This is not a shell parser. `$`, backticks, and process substitution are unsupported and
 * stay unverified.
 */
function splitOps(command: string): Scanned | null {
	const parts: string[] = [];
	const ops: string[] = [];
	let buf = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (ch === "`") return null;
		if (ch === "$" && quote !== "'") return null;
		if (quote) {
			if (ch === "\\" && quote === '"') {
				buf += ch + (command[i + 1] ?? "");
				i++;
				continue;
			}
			if (ch === quote) quote = null;
			buf += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			buf += ch;
			continue;
		}
		if (ch === "\\") {
			buf += ch + (command[i + 1] ?? "");
			i++;
			continue;
		}
		if (ch === "#") {
			while (i + 1 < command.length && command[i + 1] !== "\n") i++;
			continue;
		}
		if ((ch === "<" || ch === ">") && command[i + 1] === "(") return null;
		const two = command.slice(i, i + 2);
		if (two === "&&" || two === "||" || two === "|&") {
			parts.push(buf);
			ops.push(two);
			buf = "";
			i++;
			continue;
		}
		if (ch === "|" || ch === ";" || ch === "\n") {
			parts.push(buf);
			ops.push(ch);
			buf = "";
			continue;
		}
		if (ch === "&") {
			const prev = command[i - 1];
			if (prev === ">" || prev === "<") {
				buf += ch;
				continue;
			}
			if (command[i + 1] === ">") {
				buf += "&>";
				i++;
				if (command[i + 1] === ">") {
					buf += ">";
					i++;
				}
				continue;
			}
			parts.push(buf);
			ops.push("&");
			buf = "";
			continue;
		}
		buf += ch;
	}
	if (quote) return null;
	parts.push(buf);
	return { parts, ops };
}

function argvOf(segment: string): string[] | null {
	const argv: string[] = [];
	let i = 0;
	const s = segment.trim();
	while (i < s.length) {
		while (i < s.length && /\s/.test(s[i]!)) i++;
		if (i >= s.length) break;
		if (s[i] === ">" || s[i] === "<" || /^\d+>&?/.test(s.slice(i))) {
			while (i < s.length && !/\s/.test(s[i]!)) i++;
			continue;
		}
		let word = "";
		let q: "'" | '"' | null = null;
		while (i < s.length) {
			const ch = s[i]!;
			if (q) {
				if (ch === q) {
					q = null;
					i++;
					continue;
				}
				word += ch;
				i++;
				continue;
			}
			if (ch === "'" || ch === '"') {
				q = ch;
				i++;
				continue;
			}
			if (/\s/.test(ch) || ch === ">" || ch === "<") break;
			word += ch;
			i++;
		}
		if (q) return null;
		if (word) argv.push(word);
	}
	while (argv.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]!)) argv.shift();
	return argv;
}

function isCheckArgv(argv: string[]): boolean {
	if (argv.length === 0) return false;
	const raw = argv[0]!;
	const bin = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	const a1 = argv[1];
	const a2 = argv[2];
	if (["pytest", "vitest", "jest", "ruff", "mypy", "eslint", "phpunit", "rspec", "ctest", "luau-analyze", "selene", "shellcheck", "tsc"].includes(bin)) return true;
	if (["bun", "npm", "pnpm", "yarn", "deno"].includes(bin)) {
		if (a1 === "test" || a1 === "check" || a1 === "lint" || a1 === "typecheck" || a1 === "tsc") return true;
		if (a1 === "run" && (a2 === "test" || a2 === "check" || a2 === "lint" || a2 === "typecheck" || a2 === "tsc")) return true;
	}
	if (/^python3?(?:\.\d+)?$/.test(bin) && a1 === "-m" && (a2 === "pytest" || a2 === "unittest")) return true;
	if (bin === "cargo" && (a1 === "test" || a1 === "check" || a1 === "clippy" || a1 === "build")) return true;
	if (bin === "go" && (a1 === "test" || a1 === "vet" || a1 === "build")) return true;
	if (bin === "biome" && (a1 === "check" || a1 === "lint" || a1 === "ci")) return true;
	if (bin === "bash" && a1 === "-n") return true;
	if (bin === "make" && argv.slice(1).some((arg) => arg === "test" || arg === "check")) return true;
	if ((bin === "gradle" || bin === "gradlew") && argv.slice(1).includes("test")) return true;
	if ((bin === "flutter" || bin === "dart") && a1 === "test") return true;
	if (bin === "mix" && a1 === "test") return true;
	return false;
}

function hasRedirect(segment: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === ">" || ch === "<") return true;
	}
	return false;
}

function attributed(scanned: Scanned): boolean {
	const last = argvOf(scanned.parts.at(-1) ?? "");
	if (!last || !isCheckArgv(last)) return false;
	return scanned.ops.every((op) => op === "&&");
}

/** True when a check runner is in an executable position. Argument echoes are not checks. */
export function isCheckCommand(command: string): boolean {
	const scanned = splitOps(command);
	if (!scanned) return false;
	return scanned.parts.some((part) => {
		const argv = argvOf(part);
		return argv !== null && isCheckArgv(argv);
	});
}

/** A plain check, or `cd dir && check`, whose shell exit is the check's exit. */
function cleanCheck(command: string): boolean {
	const scanned = splitOps(command);
	if (!scanned || scanned.parts.some(hasRedirect) || !attributed(scanned)) return false;
	if (scanned.parts.length === 1) return true;
	if (scanned.parts.length === 2 && scanned.ops[0] === "&&") {
		const argv = argvOf(scanned.parts[0] ?? "");
		return argv?.[0] === "cd" && argv.length >= 2;
	}
	return false;
}

export type Result = "pass" | "fail" | "unknown";

function numberField(value: unknown, key: string): number | null {
	if (!value || typeof value !== "object" || !(key in value)) return null;
	const field = value[key];
	return typeof field === "number" && Number.isFinite(field) ? field : null;
}

const BACKGROUND_NOTICE = /Backgrounded as job \S+/;

function footerExit(text: string): number | null {
	let found: number | null = null;
	for (const match of text.matchAll(/Command exited with code (\d+)/g)) {
		const code = Number(match[1]);
		if (Number.isFinite(code)) found = code;
	}
	return found;
}

function structuredExits(details: unknown): {
	exits: number[];
	running: boolean;
	timedOut: boolean;
	failedAsync: boolean;
	completedAsync: boolean;
	service: boolean;
	finished: boolean;
} {
	const empty = { exits: [], running: false, timedOut: false, failedAsync: false, completedAsync: false, service: false, finished: false };
	if (!details || typeof details !== "object") return empty;
	const exits: number[] = [];
	const exitCode = numberField(details, "exitCode");
	if (exitCode !== null) exits.push(exitCode);
	const traceStatus = "trace" in details ? numberField(details.trace, "status") : null;
	if (traceStatus !== null) exits.push(traceStatus);
	let running = false;
	let failedAsync = false;
	let completedAsync = false;
	if ("async" in details && details.async && typeof details.async === "object" && "state" in details.async) {
		running = details.async.state === "running";
		failedAsync = details.async.state === "failed";
		completedAsync = details.async.state === "completed";
	}
	const service = "service" in details && Boolean(details.service);
	const timedOut = "timedOut" in details && details.timedOut === true;
	const finished = numberField(details, "wallTimeMs") !== null && !running && !timedOut && !service && !failedAsync;
	return { exits, running, timedOut, failedAsync, completedAsync, service, finished };
}

/**
 * The result of a check. Stdout is not an exit code. A pass requires a clean finished check:
 * structured exit 0, async completion, or a finished bash result that omits exitCode.
 * The bash tool records exitCode only on failure. Background starts, swallowed exits, pipes,
 * and missing evidence stay unknown. isError and a nonzero tool footer beat an earlier exit 0.
 */
export function checkResult(command: string, text: string, isError: boolean, details?: unknown): { result: Result; exit: number | null } {
	const scanned = splitOps(command);
	if (!scanned || !isCheckCommand(command)) return { result: "unknown", exit: null };
	const meta = structuredExits(details);
	const footer = footerExit(text);
	if (BACKGROUND_NOTICE.test(text) && !meta.completedAsync) return { result: "unknown", exit: null };
	if (isError) return { result: "fail", exit: meta.exits.find((exit) => exit !== 0) ?? (footer !== null && footer !== 0 ? footer : 1) };
	if (meta.running || meta.timedOut || meta.service || !attributed(scanned)) return { result: "unknown", exit: meta.exits.at(-1) ?? null };
	if (footer !== null && footer !== 0) return { result: "fail", exit: footer };
	if (meta.failedAsync) return { result: "fail", exit: meta.exits.find((exit) => exit !== 0) ?? 1 };
	if (meta.exits.some((exit) => exit !== 0)) return { result: "fail", exit: meta.exits.find((exit) => exit !== 0) ?? 1 };
	if (meta.exits.length > 0 || meta.finished || meta.completedAsync) return { result: "pass", exit: 0 };
	return { result: "unknown", exit: null };
}

const EDIT_TOOL: Record<string, true> = { edit: true, write: true, ast_edit: true, notebook: true };


export type Verdict = "RUNNING" | "WAITING_FOR_INPUT" | "REPORTED_DONE" | "VERIFIED" | "FAILED" | "BLOCKED";

export type Check = { t: number; cmd: string; cwd?: string; exit: number | null; result: Result };

export type Run = {
	intent: string;
	started: number;
	edits: number;
	lastEdit: number;
	lastSideEffect: number;
	checks: Check[];
	files: string[];
};

function blankRun(intent: string): Run {
	return { intent, started: Date.now(), edits: 0, lastEdit: 0, lastSideEffect: 0, checks: [], files: [] };
}

function checkKey(check: Check): string {
	return `${check.cwd ?? ""}\0${check.cmd}`;
}

function lastWhere(list: Check[], pred: (check: Check) => boolean): Check | undefined {
	for (let i = list.length - 1; i >= 0; i--) if (pred(list[i]!)) return list[i];
	return undefined;
}

/**
 * Only a passing check after the last edit and after later shell/eval side effects is proof.
 * A failure or unknown stays until that same command and cwd passes. Another command's pass
 * does not clear it. An agent's claim alone is REPORTED_DONE.
 */
export function verdictOf(run: Run, claim: string): { verdict: Verdict; reason: string; evidence?: Check } {
	if (/\b(BLOCKED|PARTIAL)\b|\bengel(lendi|li)\b/i.test(claim.slice(-1500))) {
		return { verdict: "BLOCKED", reason: "agent reported a blocker" };
	}
	const cutoff = Math.max(run.lastEdit, run.lastSideEffect ?? 0);
	const fresh = (check: Check) => cutoff === 0 || check.t > cutoff;
	const groups = new Map<string, Check[]>();
	for (const check of run.checks) {
		const key = checkKey(check);
		const list = groups.get(key) ?? [];
		list.push(check);
		groups.set(key, list);
	}
	let fail: Check | undefined;
	let unknown: Check | undefined;
	let pass: Check | undefined;
	for (const list of groups.values()) {
		const passAfter = lastWhere(list, (check) => check.result === "pass" && fresh(check));
		const failed = lastWhere(list, (check) => check.result === "fail");
		if (failed && !(passAfter && passAfter.t > failed.t)) fail = failed;
		const unresolved = lastWhere(list, (check) => check.result === "unknown");
		if (unresolved && !(passAfter && passAfter.t > unresolved.t)) unknown = unresolved;
		if (passAfter) pass = passAfter;
	}
	if (fail) return { verdict: "FAILED", reason: `check failed and has not passed again (exit ${fail.exit ?? "?"})`, evidence: fail };
	if (unknown) return { verdict: "REPORTED_DONE", reason: "a check is unverified", evidence: unknown };
	if (pass) return { verdict: "VERIFIED", reason: run.edits ? "a check passed after the last edit" : "a check passed", evidence: pass };
	if (run.edits > 0 || (run.lastSideEffect ?? 0) > 0) {
		return { verdict: "REPORTED_DONE", reason: run.lastSideEffect ? "shell or eval side effect after the last check" : "files changed, no check ran", evidence: run.checks.at(-1) };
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
	appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
	try {
		chmodSync(file, 0o600);
	} catch {
		/* ignore */
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(textOfBlock).filter(Boolean).join("\n");
}

function cwdOf(input: unknown, details: unknown, ctx: Ctx): string {
	const read = (value: unknown): string => {
		if (!value || typeof value !== "object" || !("cwd" in value)) return "";
		const cwd = value.cwd;
		return typeof cwd === "string" && cwd ? cwd : "";
	};
	return read(details) || read(input) || ctx.cwd || "";
}

function purposeOf(event: unknown): string {
	if (!event || typeof event !== "object" || !("purpose" in event) || typeof event.purpose !== "string") return "unknown";
	const purpose = event.purpose.trim();
	return purpose ? purpose.slice(0, 64) : "unknown";
}


/** Records one event for the session; kasa-context calls this for its retrieval stage. */
export function record(ctx: Ctx, event: Record<string, unknown>) {
	const s = sessionOf(ctx);
	if (!s) return;
	try {
		const dir = ledgerDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		append(join(dir, `${s.id}.jsonl`), { t: Date.now(), agent: ctx.agent?.kind === "sub" ? ctx.agent.name ?? "sub" : "main", ...event });
	} catch {
		/* the ledger must never break a session */
	}
}

export default function (pi: ExtensionAPI): void {
	const dir = ledgerDir();
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
	} catch {
		return;
	}
	let run: Run | null = null;
	let verdict: Verdict | null = null;
	let requests = 0;
	let lastKasa: { sha: string; probe: string; paths: string[] } | null = null;
	let tick = 0;
	// Verdict reason, claim and the last real request; kept across status writes of the turn.
	let extra: Record<string, unknown> = {};
	const stamp = () => {
		tick = Math.max(tick + 1, Date.now());
		return tick;
	};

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
				verification_scope: VERIFICATION_SCOPE,
			};
			const file = join(dir, `${s.id}.json`);
			writeFileSync(file, JSON.stringify(status), { mode: 0o600 });
			chmodSync(file, 0o600);
		} catch {
			/* ignore */
		}
	};

	// Every prompt that reaches the model, typed, sent by Tern (TSP) or given on the command line.
	pi.on("before_agent_start", (event: { prompt?: string }, ctx: Ctx) => {
		if (ctx.agent?.kind === "sub") return;
		const text = typeof event?.prompt === "string" ? event.prompt : "";
		if (!text.trim()) return;
		run = blankRun(mask(text.slice(0, 600)));
		verdict = "RUNNING";
		extra = {};
		record(ctx, { k: "intent", text: run.intent });
		writeStatus(ctx);
		return undefined;
	});

	pi.on("tool_result", (event: { toolName?: string; input?: Record<string, unknown>; content?: unknown; isError?: boolean; details?: unknown }, ctx: Ctx) => {
		const tool = String(event?.toolName ?? "?");
		if (!run) run = blankRun("");
		if (EDIT_TOOL[tool] && !event.isError) {
			const raw = event.input?.path ?? event.input?.file_path;
			let path = typeof raw === "string" ? raw : "";
			if (!path && typeof event.input?.input === "string") path = /^\[([^\]#\n]+)#[0-9A-Fa-f]{4}\]$/m.exec(event.input.input)?.[1] ?? "";
			run.edits += 1;
			run.lastEdit = stamp();
			if (path && !run.files.includes(path)) run.files.push(path);
			record(ctx, { k: "edit", tool, path });
		} else if (tool === "bash" || tool === "eval") {
			const cmd = String(event.input?.command ?? event.input?.code ?? "");
			const t = stamp();
			if (tool === "bash" && isCheckCommand(cmd)) {
				const out = textOf(event.content);
				const check: Check = { t, cmd: mask(cmd.slice(0, 240)), cwd: cwdOf(event.input, event.details, ctx), ...checkResult(cmd, out, Boolean(event.isError), event.details) };
				run.checks.push(check);
				record(ctx, { k: "check", ...check, tail: mask(out.slice(-400)) });
			}
			// Unknown shell or eval side effects invalidate earlier proof. A clean check does not.
			if (tool === "eval" || !cleanCheck(cmd)) {
				run.lastSideEffect = stamp();
				record(ctx, { k: "side_effect", tool, cmd: mask(cmd.slice(0, 240)) });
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

	// Stage 2 (provider hook): what the hook sees. Purpose is recorded only when the event exposes it.
	pi.on("before_provider_request", (event: { payload?: unknown; purpose?: unknown }, ctx: Ctx) => {
		try {
			const payload = event?.payload;
			const { sizes, total, messages } = payloadSizes(payload);
			const original = JSON.stringify(payload ?? null);
			const purpose = purposeOf(event);
			requests += 1;
			const kasaSent = lastKasa ? original.includes(JSON.stringify(lastKasa.probe).slice(1, -1)) : null;
			record(ctx, {
				k: "request",
				n: requests,
				purpose,
				model: ctx.model ? `${ctx.model.provider ?? ""}/${ctx.model.id ?? ""}` : undefined,
				total,
				messages,
				sizes,
				kasa: lastKasa ? { sha: lastKasa.sha, paths: lastKasa.paths, sent: kasaSent } : null,
			});
			const s = sessionOf(ctx);
			if (s && ctx.agent?.kind !== "sub") {
				const file = join(dir, `${s.id}.last-request.json`);
				writeFileSync(file, redactedPayload(payload), { mode: 0o600 });
				chmodSync(file, 0o600);
				extra.last_request = { t: Date.now(), total, sizes, kasa_sent: kasaSent, kasa_paths: lastKasa?.paths ?? [], purpose };
				writeStatus(ctx);
			}
		} catch {
			/* observation must never change or break the request */
		}
		return undefined;
	});
}
