import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/**
 * Stops the "devam" loop. On a main-agent settle, queues at most two
 * user-attributed follow-ups when work is still open. A legitimate decision,
 * an open ask, a user stop, or a usage/limit wait never continues.
 *
 * OMP_CONTINUE_GUARD=0 turns the hook off. The file does nothing until it is
 * linked into ~/.omp/agent/extensions.
 *
 * session_stop's continue:true path is a hidden agent message (display:false).
 * Those reminders are already ignored, so this hook uses sendUserMessage
 * followUp instead, and does not also return continue:true.
 */

export const MAX_AUTO_CONTINUES = 2;

const STOP_COMMAND =
	/^(?:lütfen |please )?(?:dur|durdur|durduralım|durduralim|stop|yeter|iptal|vazgeç|vazgec|cancel|halt|abort|kes)\b/i;
const STOP_PHRASE = /\b(?:durduralım|durduralim|dur artık|stop now|yeter artık|iptal et)\b/i;

const LIMIT =
	/usage limit|rate limit|quota|try again later|too many requests|\b429\b|billing|limit doldu|kapasite doldu|usage wait|reset at/i;

const LEGIT =
	/karar senin|kararını söyle|kararini soyle|onayını bekliyorum|onayini bekliyorum|onay verirsen|kabul ediyor musun|hangisini istersen|neyi kastettin|do you approve|which do you (?:want|prefer)|sırada:\s*sen\b|ücretsiz deneme|yeniden başlat|satın al|\bpurchase\b|\bdeploy\b|\bpublish\b|anahtarın var mı|anahtarin var mi|\bşifre\b|\bapi[_ -]?key\b|\bcredential/i;

const DERIVABLE =
	/devam ed(?:eyim|elim) mi|should I (?:continue|proceed|keep going)|shall I (?:continue|proceed)|want me to continue|devam etmemi ister misin/i;

const UNFINISHED =
	/sıradaki (?:tek )?adım|sıradaki iş|sırada:\s*(?!yok\b|sen\b)|doğruluyorum|getireceğim|başlıyorum|basliyorum|yazacağım|yazacagim|çalıştıracağım|calistiracagim|oynatmaya hazır|oynatmaya hazir|başla dediğinde|basla dediginde|I am finding|I['’]ll (?:extract|fix|finish|write|continue|check)|henüz doğrulamadım|henuz dogrulamadm/i;

const DONE = /sırada:\s*yok\b|bekleyen (?:bir )?(?:şey|iş) yok|\btamamlandı\b|\btamamlandi\b|\bnothing (?:is )?pending\b|\bno pending\b/i;

export type GuardInput = {
	enabled: boolean;
	continuesUsed: number;
	userSaidStop: boolean;
	limitWait: boolean;
	askPending: boolean;
	openTodos: number;
	lastAssistantText: string;
	hadToolWork: boolean;
};

export type GuardDecision = {
	action: "continue" | "stop";
	reason: string;
	message?: string;
};

type ContentPart = { type?: string; text?: string };
type TodoTask = { status?: string };
type TodoPhase = { tasks?: TodoTask[] };

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const text = (part as ContentPart).text;
			return typeof text === "string" ? text : "";
		})
		.filter(Boolean)
		.join("\n");
}

/** A stop command, not a complaint that contains "durdun" or "did you stop". */
export function userSaidStop(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	return STOP_COMMAND.test(trimmed) || STOP_PHRASE.test(trimmed);
}

export function isLimitWait(text: string): boolean {
	return LIMIT.test(text);
}

export function isLegitDecision(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (LEGIT.test(trimmed)) return true;
	return /\btoken\b/i.test(trimmed) && /[?？]/.test(trimmed);
}

export function isDerivableQuestion(text: string): boolean {
	const line = text.split(/\r?\n/).map((row) => row.trim()).filter(Boolean).at(-1) ?? "";
	if (!/[?？]\s*$/.test(line)) return false;
	if (isLegitDecision(text)) return false;
	return DERIVABLE.test(line);
}

export function isEmptyStop(text: string): boolean {
	const trimmed = text.trim();
	return trimmed === "" || trimmed === "." || trimmed === "…" || trimmed === "...";
}

export function isDoneClaim(text: string): boolean {
	return DONE.test(text);
}

export function isUnfinished(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || isEmptyStop(trimmed) || isDoneClaim(trimmed) || isLegitDecision(trimmed)) return false;
	if (/[?？]\s*$/.test(trimmed)) return false;
	return UNFINISHED.test(trimmed);
}

export function countOpenTodos(phases: unknown): number {
	if (!Array.isArray(phases)) return 0;
	let open = 0;
	for (const phase of phases) {
		const tasks = phase && typeof phase === "object" ? (phase as TodoPhase).tasks : undefined;
		if (!Array.isArray(tasks)) continue;
		for (const task of tasks) {
			if (task?.status === "pending" || task?.status === "in_progress") open += 1;
		}
	}
	return open;
}

export function continueMessage(openItems: number): string {
	const count = Math.max(1, openItems);
	return `devam: ${count} açık iş var`;
}

/**
 * Conservative settle decision. Unknown questions stop. Open todos and an
 * allowlisted stall question continue. A named next step, or a dot-stop after
 * tool work, continues once the hard stops are clear.
 */
export function decideContinue(input: GuardInput): GuardDecision {
	if (!input.enabled) return { action: "stop", reason: "disabled" };
	if (input.continuesUsed >= MAX_AUTO_CONTINUES) return { action: "stop", reason: "cap" };
	if (input.userSaidStop) return { action: "stop", reason: "user-stop" };
	if (input.limitWait || isLimitWait(input.lastAssistantText)) return { action: "stop", reason: "limit-wait" };
	if (input.askPending) return { action: "stop", reason: "ask-pending" };
	if (isLegitDecision(input.lastAssistantText)) return { action: "stop", reason: "legit-decision" };

	const text = input.lastAssistantText;
	const asks = /[?？]\s*$/.test(text.trim());
	if (asks && !isDerivableQuestion(text)) return { action: "stop", reason: "unknown-question" };

	if (input.openTodos > 0) {
		return { action: "continue", reason: "open-todos", message: continueMessage(input.openTodos) };
	}
	if (isDerivableQuestion(text)) {
		return { action: "continue", reason: "derivable-question", message: continueMessage(1) };
	}
	if (isUnfinished(text)) {
		return { action: "continue", reason: "unfinished", message: continueMessage(1) };
	}
	if (isEmptyStop(text) && input.hadToolWork) {
		return { action: "continue", reason: "empty-stop", message: continueMessage(1) };
	}
	return { action: "stop", reason: "settled" };
}

export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMP_CONTINUE_GUARD !== "0";
}

type StopEvent = {
	stop_hook_active?: boolean;
	last_assistant_message?: { content?: unknown };
	messages?: { role?: string; content?: unknown }[];
};

type ToolEvent = {
	toolName?: string;
	content?: unknown;
	isError?: boolean;
	details?: { phases?: unknown };
};

function contentOf(message: { content?: unknown } | undefined): unknown {
	return message?.content;
}

export function lastAssistantText(event: StopEvent): string {
	if (event.last_assistant_message) return textOf(contentOf(event.last_assistant_message));
	const messages = event.messages ?? [];
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") return textOf(messages[i].content);
	}
	return "";
}

export default function (pi: ExtensionAPI): void {
	let continuesUsed = 0;
	let saidStop = false;
	let limitWait = false;
	let askPending = false;
	let openTodos = 0;
	let hadToolWork = false;
	let sending = false;

	const main = (ctx: { agent?: { kind?: string } } | undefined): boolean =>
		!ctx?.agent?.kind || ctx.agent.kind === "main";

	pi.on("input", (event: { text?: string; source?: string }, ctx) => {
		if (!main(ctx) || event.source === "extension") return;
		continuesUsed = 0;
		saidStop = userSaidStop(event.text ?? "");
		limitWait = false;
		askPending = false;
		hadToolWork = false;
		sending = false;
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!main(ctx)) return;
		sending = false;
		hadToolWork = false;
	});

	pi.on("tool_call", (event: { toolName?: string }, ctx) => {
		if (!main(ctx)) return;
		hadToolWork = true;
		if (event.toolName === "ask") askPending = true;
	});

	pi.on("tool_result", (event: ToolEvent, ctx) => {
		if (!main(ctx)) return;
		if (event.toolName === "ask") askPending = false;
		if (event.toolName === "todo" && !event.isError && event.details && "phases" in event.details) {
			openTodos = countOpenTodos(event.details.phases);
		}
		if (event.isError && isLimitWait(textOf(event.content))) limitWait = true;
	});

	pi.on("session_stop", (event: StopEvent, ctx) => {
		if (!main(ctx) || event.stop_hook_active || sending) return;
		if (ctx.hasPendingMessages?.()) return;
		const decision = decideContinue({
			enabled: guardEnabled(),
			continuesUsed,
			userSaidStop: saidStop,
			limitWait,
			askPending,
			openTodos,
			lastAssistantText: lastAssistantText(event),
			hadToolWork,
		});
		if (decision.action !== "continue" || !decision.message) return;
		sending = true;
		continuesUsed += 1;
		try {
			pi.sendUserMessage(decision.message, { deliverAs: "followUp", attribution: "user" });
		} catch {
			continuesUsed -= 1;
			sending = false;
		}
	});
}
