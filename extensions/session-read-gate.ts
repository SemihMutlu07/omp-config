import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/**
 * A truncated session read is not the session. The full text lives in a file
 * written by show_session.py --full. This gate marks the tool result incomplete
 * and, once per user prompt, continues the turn until that file is named.
 */

const SHOW = "python3 ~/.agents/skills/analyze-sessions/scripts/show_session.py";
const INCOMPLETE =
	/more chars elided|Output truncated|Some lines truncated to|Showing files \d|\[truncated\]|\.\.\. truncated|truncated to header/i;

export type SessionTarget = { key: string; recover: string };

type Content = { type?: string; text?: string };
type ToolEvent = {
	toolName?: string;
	input?: Record<string, unknown>;
	content?: Content[];
};

export function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
		.filter((part) => part.length > 0)
		.join("\n");
}

function sessionIdFrom(value: string): string | null {
	const match = value.match(/\b(01[0-9a-f]{6})(?:-[0-9a-f-]{20,})?\b/i);
	return match ? match[1].toLowerCase() : null;
}

function recover(id: string | null, path: string): string {
	if (id) {
		return (
			`${SHOW} --full --session ${id}\n` +
			`Stdout is an index. Read the SESSION_COMPLETE file with line ranges until its last line.`
		);
	}
	return `The session file is ${path}. Read it with an explicit line range past the cut. Do not answer from the cut page.`;
}

/** A bash invocation or a session jsonl read. Reading the script source is not one. */
export function sessionReadTarget(toolName: string, input: Record<string, unknown> | undefined): SessionTarget | null {
	const command = typeof input?.command === "string" ? input.command : "";
	const path = typeof input?.path === "string" ? input.path : "";
	const blob = `${command}\n${path}`;
	const history = blob.match(/history:\/\/([0-9a-f-]{8,})/i);
	if (history && (toolName === "read" || toolName === "bash")) {
		const id = history[1].slice(0, 8).toLowerCase();
		return { key: `session:${id}`, recover: recover(id, path) };
	}
	const jsonl = /\/agent\/sessions\/.+\.jsonl/.test(blob);
	const invoked =
		toolName === "bash" && /(?:^|\s)\S*(?:show_session|search)\.py(?:\s|$)/.test(command);
	if (!jsonl && !invoked) return null;
	if (toolName !== "bash" && toolName !== "read" && toolName !== "grep") return null;
	const id = sessionIdFrom(blob);
	const key = id ? `session:${id}` : `path:${path || command.slice(0, 120)}`;
	return { key, recover: recover(id, path || command) };
}

/** True when this result cannot stand in for the session. */
export function isIncompleteSessionRead(text: string, command: string): boolean {
	if (text.includes("SESSION_COMPLETE ")) return false;
	if (/history:\/\//.test(command)) return true;
	if (/(?:^|\s)\S*show_session\.py(?:\s|$)/.test(command) && !/--full\b/.test(command)) return true;
	return INCOMPLETE.test(text);
}

export type Span = { start: number; end: number };
type Debt = { recover: string; file?: string; lines?: number; spans: Span[] };

const COMPLETE = /SESSION_COMPLETE\s+(\S+)[\s\S]*?\blines=(\d+)/;

export function completionOf(text: string): { file: string; lines: number } | null {
	const match = text.match(COMPLETE);
	if (!match) return null;
	return { file: match[1], lines: Number(match[2]) };
}

/** Inclusive line span from a read selector. A bare path or an open end is not a span. `:raw` is still a span. */
export function spanFromPath(path: string): Span | null {
	const range = path.match(/:(\d+)-(\d+)(?::raw)?$/);
	if (!range) return null;
	const start = Number(range[1]);
	const end = Number(range[2]);
	if (start < 1 || end < start) return null;
	return { start, end };
}

/**
 * True when this read was cut by the tool. Numbered file lines are content:
 * a transcript may quote "truncated" without being a cut page.
 */
export function pageWasCut(text: string): boolean {
	const footer = text
		.split("\n")
		.filter((line) => !/^\s*\d+[:|]/.test(line))
		.join("\n");
	return INCOMPLETE.test(footer);
}

/** True when the spans together include every line from 1 through `lines`. */
export function coversAll(lines: number, spans: Span[]): boolean {
	if (lines < 1) return false;
	const ordered = [...spans].sort((a, b) => a.start - b.start);
	let next = 1;
	for (const span of ordered) {
		if (span.start > next) return false;
		next = Math.max(next, span.end + 1);
		if (next > lines) return true;
	}
	return next > lines;
}

export default function (pi: ExtensionAPI) {
	const debts = new Map<string, Debt>();
	let repaired = false;

	pi.on("input", () => {
		debts.clear();
		repaired = false;
	});

	pi.on("tool_result", (event: ToolEvent & { isError?: boolean }) => {
		const command = typeof event.input?.command === "string" ? event.input.command : "";
		const path = typeof event.input?.path === "string" ? event.input.path : "";
		const text = textOf(event.content);
		if (event.toolName === "read" && !event.isError) {
			for (const [key, debt] of debts) {
				if (!debt.file || !debt.lines || !path.includes(debt.file) || pageWasCut(text)) continue;
				const span = spanFromPath(path);
				if (!span) continue;
				debt.spans.push(span);
				if (coversAll(debt.lines, debt.spans)) debts.delete(key);
			}
		}
		const owed = [...debts.entries()].find(([, debt]) => debt.file && path.includes(debt.file));
		if (owed && event.toolName === "read" && pageWasCut(text)) {
			const recover = `Continue reading ${owed[1].file} past the cut, until line ${owed[1].lines}. A cut page is not the session.`;
			debts.set(owed[0], { ...owed[1], recover });
			return {
				content: [...(event.content ?? []), { type: "text", text: `INCOMPLETE SESSION READ.\n${recover}` }],
			};
		}
		const target = sessionReadTarget(event.toolName ?? "", event.input);
		if (!target) return;
		const written = completionOf(text);
		if (written) {
			const recover =
				`Read ${written.file} with line ranges until line ${written.lines}. A cut page is not the session.`;
			const prior = debts.get(target.key);
			debts.set(target.key, {
				recover,
				file: written.file,
				lines: written.lines,
				spans: prior?.file === written.file ? prior.spans : [],
			});
			return {
				content: [
					...(event.content ?? []),
					{ type: "text", text: `INCOMPLETE SESSION READ. The index is not the session.\n${recover}` },
				],
			};
		}
		if (!isIncompleteSessionRead(text, `${command}\n${path}`)) {
			if (!debts.get(target.key)?.file) debts.delete(target.key);
			return;
		}
		const existing = debts.get(target.key);
		debts.set(target.key, existing?.file ? existing : { recover: target.recover, spans: [] });
		const note =
			"INCOMPLETE SESSION READ. This page is not the session. Do not answer from it.\n" +
			(debts.get(target.key)?.recover ?? target.recover);
		return { content: [...(event.content ?? []), { type: "text", text: note }] };
	});

	pi.on("session_stop", (event: { stop_hook_active?: boolean }, ctx: { agent?: { kind?: string } }) => {
		if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
		if (event.stop_hook_active || repaired || debts.size === 0) return;
		repaired = true;
		const steps = [...debts.values()].map((debt) => debt.recover).join("\n\n");
		return {
			continue: true,
			additionalContext:
				"A session read in this turn was truncated. Answer only after the complete file is read to its last line.\n" +
				steps,
		};
	});
}
