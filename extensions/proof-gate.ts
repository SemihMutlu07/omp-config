import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/**
 * A done-claim after a file change needs a later check. On a main-agent
 * settle, queue at most one user-attributed follow-up when this turn wrote
 * files and no verification-like call ran after the last write.
 *
 * session_stop's continue:true path is a hidden agent message (display:false).
 * Those reminders are already ignored, so this hook uses sendUserMessage
 * followUp instead, and does not also return continue:true.
 *
 * OMP_PROOF_GATE=0 turns the hook off. A pending follow-up (continue-guard's
 * included, once the queue shows it) is not doubled. When that queue is not
 * visible yet, a module-level cap allows one reminder per session per 5 minutes.
 */

export const PROOF_FOLLOW_UP =
	'Kanıt yok: değişiklikten sonra hangi kontrolü çalıştırdın? Çalıştır ve çıktısını göster, ya da "doğrulanmadı" de.';

export const REMIND_WINDOW_MS = 5 * 60 * 1000;

const CHANGE_TOOLS: Record<string, true> = {
	edit: true,
	write: true,
	ast_edit: true,
};

const FILE_REDIRECT = /(?:^|[^>])>{1,2}(?!&|=)\s*(?!\/dev\/null\b)['"]?[^\s'"`;|&]/;
const AMP_REDIRECT = /&>\s*(?!\/dev\/null\b)['"]?[^\s'"`;|&]/;
const MUTATOR =
	/(?:^|[\n;&|`(]|&&|\|\|)\s*(?:(?:sudo|command)\s+)?(?:cp|mv|rm|mkdir|rmdir|touch|ln|install|truncate|tee|chmod|chown|chgrp|dd|rsync|scp)\b/i;
const INPLACE = /(?:^|[\n;&|`(])\s*(?:sudo\s+)?(?:sed|perl)\b[^\n;&|]*\s-\S*i/i;
const GIT_WRITE =
	/\bgit\b(?:\s+-[^\s]+)*\s+(?:commit|add|checkout|switch|restore|reset|merge|rebase|cherry-pick|clean|am)\b/i;
const PKG_WRITE = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|link)\b/i;

const DONE_WORD =
	/(?<![\p{L}\p{N}_])(tamamland[ıi]|tamamlad[ıi]m|bitti|yapt[ıi]m|completed|fixed|ready|done|tamam)(?![\p{L}\p{N}_])/giu;
const BEFORE_NEGATED =
	/(?:^|[\s(])(?:not|never|no|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|haven['’]t|hasn['’]t|didn['’]t|de[gğ]il)\s+$/iu;
const AFTER_NEGATED = /^\s*(?:de[gğ]il|yok)\b/iu;
const UNVERIFIED = /unverified|do[gğ]rulanmad[ıi]|kontrol\s+(?:ç|c)al[ıi](?:ş|s)t[ıi]rmad[ıi]m/iu;
const QUESTION_CLOSE = /[?？]\s*$/;
const UNFINISHED =
	/sıradaki (?:tek )?adım|sıradaki iş|sırada:\s*(?!yok\b|sen\b)|oynatmaya hazır|oynatmaya hazir|başla dediğinde|basla dediginde|henüz doğrulamadım|henuz dogrulamadm|henüz kaydetmedim|henuz kaydetmedim|\bnext I(?:['’]ll| will)\b/i;

export type ProofInput = {
	/** Index of the last file-changing tool call, or null when this turn did not write. */
	changedAfterIndex: number | null;
	/** Index of the last verification-like tool call, or null when none ran. */
	verifiedAfterIndex: number | null;
	finalText: string;
	alreadyReminded: boolean;
};

export type ProofDecision = {
	remind: boolean;
	message?: string;
};

type StopEvent = {
	stop_hook_active?: boolean;
	last_assistant_message?: { content?: unknown };
	messages?: { role?: string; content?: unknown }[];
};
type ToolEvent = {
	toolName?: string;
	input?: unknown;
	args?: unknown;
	isError?: boolean;
	details?: { phases?: unknown };
};
type GateCtx = {
	agent?: { kind?: string };
	hasPendingMessages?: () => boolean;
	sessionManager?: { getSessionId?: () => string };
};

const remindedAtBySession = new Map<string, number>();

export function resetProofReminders(): void {
	remindedAtBySession.clear();
}

export function proofEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMP_PROOF_GATE !== "0";
}

/** Clear file mutation: redirect, mutator, in-place edit, git write, or package install. */
export function bashWrites(command: string): boolean {
	if (!command) return false;
	return (
		FILE_REDIRECT.test(command) ||
		AMP_REDIRECT.test(command) ||
		MUTATOR.test(command) ||
		INPLACE.test(command) ||
		GIT_WRITE.test(command) ||
		PKG_WRITE.test(command)
	);
}

function commandOf(input: unknown): string {
	if (typeof input === "string") return input;
	if (!input || typeof input !== "object") return "";
	const command = "command" in input ? input.command : undefined;
	if (typeof command === "string") return command;
	if (Array.isArray(command)) return command.map((part) => String(part)).join(" ");
	if ("cmd" in input && typeof input.cmd === "string") return input.cmd;
	return "";
}

/** edit/write/ast_edit, or a bash command that clearly mutates files. */
export function isFileChange(toolName: string, input: unknown): boolean {
	const name = toolName.toLowerCase();
	if (CHANGE_TOOLS[name]) return true;
	if (name === "bash") return bashWrites(commandOf(input));
	return false;
}

/** A non-writing bash, an eval, or lsp diagnostics. A write is not its own check. */
export function isVerification(toolName: string, input: unknown): boolean {
	const name = toolName.toLowerCase();
	if (name === "eval") return true;
	if (name === "lsp") {
		if (!input || typeof input !== "object" || !("action" in input)) return false;
		return input.action === "diagnostics";
	}
	if (name === "bash") return !bashWrites(commandOf(input));
	return false;
}

export function hasDoneClaim(text: string): boolean {
	const re = new RegExp(DONE_WORD.source, DONE_WORD.flags);
	for (const match of text.matchAll(re)) {
		const at = match.index ?? 0;
		const before = text.slice(Math.max(0, at - 32), at);
		const after = text.slice(at + match[0].length, at + match[0].length + 16);
		if (BEFORE_NEGATED.test(before) || AFTER_NEGATED.test(after)) continue;
		return true;
	}
	return false;
}

/** Negative or missing indexes mean the call did not happen. */
function seenIndex(value: number | null | undefined): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	return value;
}

/**
 * Remind only when a write is newer than the last check, the close is a
 * done-claim, and this turn was not already reminded. Questions, read-only
 * turns, and an explicit unverified admission stay quiet.
 */
export function decideProof(input: ProofInput): ProofDecision {
	try {
		if (!input || input.alreadyReminded) return { remind: false };
		const changed = seenIndex(input.changedAfterIndex);
		if (changed == null) return { remind: false };
		const verified = seenIndex(input.verifiedAfterIndex);
		if (verified != null && verified > changed) return { remind: false };
		const text = typeof input.finalText === "string" ? input.finalText : "";
		if (!text.trim() || UNVERIFIED.test(text) || QUESTION_CLOSE.test(text.trim()) || !hasDoneClaim(text)) {
			return { remind: false };
		}
		return { remind: true, message: PROOF_FOLLOW_UP };
	} catch {
		return { remind: false };
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const lines: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object" || !("text" in part) || typeof part.text !== "string") continue;
		if ("type" in part && part.type && part.type !== "text") continue;
		if (part.text) lines.push(part.text);
	}
	return lines.join("\n");
}

function lastAssistantText(event: StopEvent | undefined): string {
	const message = event?.last_assistant_message;
	if (message) return textOf(message.content);
	const messages = event?.messages ?? [];
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") return textOf(messages[i].content);
	}
	return "";
}

function countOpenTodos(phases: unknown): number {
	if (!Array.isArray(phases)) return 0;
	let open = 0;
	for (const phase of phases) {
		if (!phase || typeof phase !== "object" || !("tasks" in phase) || !Array.isArray(phase.tasks)) continue;
		for (const task of phase.tasks) {
			if (!task || typeof task !== "object" || !("status" in task)) continue;
			if (task.status === "pending" || task.status === "in_progress") open += 1;
		}
	}
	return open;
}

/** continue-guard will queue on open todos or a named next step. Don't add a second follow-up. */
export function continueGuardLikely(text: string, openTodos: number, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.OMP_CONTINUE_GUARD === "0") return false;
	if (openTodos > 0) return true;
	const trimmed = text.trim();
	if (!trimmed || QUESTION_CLOSE.test(trimmed)) return false;
	return UNFINISHED.test(trimmed);
}

function isMain(ctx: GateCtx | undefined): boolean {
	return ctx?.agent?.kind === "main";
}

function sessionIdOf(ctx: GateCtx | undefined): string {
	try {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id ? id : "main";
	} catch {
		return "main";
	}
}

export default function (pi: ExtensionAPI): void {
	let seq = 0;
	let changedAfterIndex: number | null = null;
	let verifiedAfterIndex: number | null = null;
	let remindedThisTurn = false;
	let openTodos = 0;

	const resetTurn = (): void => {
		seq = 0;
		changedAfterIndex = null;
		verifiedAfterIndex = null;
		remindedThisTurn = false;
	};

	pi.on("input", (_event, ctx) => {
		try {
			if (!isMain(ctx)) return;
			resetTurn();
		} catch {
			/* advisory only */
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		try {
			if (!isMain(ctx)) return;
			resetTurn();
		} catch {
			/* advisory only */
		}
	});

	pi.on("tool_call", (event: ToolEvent, ctx) => {
		try {
			if (!isMain(ctx) || !event?.toolName) return;
			seq += 1;
			const input = event.input ?? event.args;
			if (isFileChange(event.toolName, input)) {
				changedAfterIndex = seq;
				return;
			}
			if (isVerification(event.toolName, input)) verifiedAfterIndex = seq;
		} catch {
			/* advisory only */
		}
	});

	pi.on("tool_result", (event: ToolEvent, ctx) => {
		try {
			if (!isMain(ctx) || event?.toolName !== "todo" || event.isError) return;
			if (!event.details || typeof event.details !== "object" || !("phases" in event.details)) return;
			openTodos = countOpenTodos(event.details.phases);
		} catch {
			/* advisory only */
		}
	});

	pi.on("session_stop", (event: StopEvent, ctx: GateCtx) => {
		let stamped = false;
		const sessionId = sessionIdOf(ctx);
		try {
			if (!isMain(ctx) || event?.stop_hook_active || !proofEnabled()) return;
			if (ctx.hasPendingMessages?.()) return;
			const text = lastAssistantText(event);
			if (continueGuardLikely(text, openTodos)) return;
			const remindedAt = remindedAtBySession.get(sessionId);
			const decision = decideProof({
				changedAfterIndex,
				verifiedAfterIndex,
				finalText: text,
				alreadyReminded: remindedThisTurn || (remindedAt != null && Date.now() - remindedAt < REMIND_WINDOW_MS),
			});
			if (!decision.remind || !decision.message) return;
			remindedThisTurn = true;
			remindedAtBySession.set(sessionId, Date.now());
			stamped = true;
			pi.sendUserMessage(decision.message, { deliverAs: "followUp", attribution: "user" });
		} catch {
			remindedThisTurn = false;
			if (stamped) remindedAtBySession.delete(sessionId);
		}
	});
}
