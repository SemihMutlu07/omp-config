/**
 * Notion write gate. Mutating Notion MCP tools stay blocked unless the main
 * agent's last 3 user messages contain the word "notion". Subagents always
 * block. Unreadable history fails closed. OMP_NOTION_GATE=0 disables the gate.
 * Read tools (fetch, search, query, get_*, list_*) are never blocked. Handlers
 * never throw: a failure on a mutating call returns a block result.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export const NOTION_BLOCK_REASON =
	'Notion yazma kapalı: son mesajlarında "notion" geçmiyor. Kasa kullan ya da Semih\'e sor.';

export const USER_LOOKBACK = 3;

const MUTATING: Record<string, true> = {
	create_pages: true,
	create_database: true,
	create_comment: true,
	create_view: true,
	create_folder: true,
	create_meeting_note: true,
	create_attachment: true,
	update_page: true,
	update_data_source: true,
	update_view: true,
	update_folder: true,
	update_comment: true,
	move_pages: true,
	delete_pages: true,
	delete_databases: true,
	delete_comment: true,
	duplicate_page: true,
	restore_pages: true,
	restore_version: true,
	update_sidebar_tabs: true,
	update_page_favorites: true,
	upload_skill: true,
};

const READ_ACTION = /^(?:fetch|search|query)(?:_|$)|^(?:get|list)_/;
const NOTION_WORD = /(?<![\p{L}\p{N}_])notion(?![\p{L}\p{N}_])/iu;
const NOTION_TOKEN = /(?:mcp__)?notion[_-][A-Za-z0-9_-]+/gi;

export type NotionDecision = { block: false } | { block: true; reason: string };

export type NotionGateInput = {
	toolName: string;
	agentKind?: string;
	recentUserTexts?: string[] | null;
};

export function notionGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMP_NOTION_GATE !== "0";
}

function actionOf(toolName: string): string {
	const lower = toolName.toLowerCase();
	const at = lower.lastIndexOf("notion");
	if (at < 0) return lower.replace(/-/g, "_");
	return lower
		.slice(at + "notion".length)
		.replace(/^[_-]+/, "")
		.replace(/-/g, "_");
}

export function isMutatingNotionTool(toolName: string): boolean {
	if (!toolName || !/notion/i.test(toolName)) return false;
	const action = actionOf(toolName);
	if (!action || READ_ACTION.test(action)) return false;
	if (action.startsWith("convert_")) return true;
	return MUTATING[action] === true;
}

export function mentionsNotion(texts: readonly string[]): boolean {
	return texts.slice(-USER_LOOKBACK).some(text => NOTION_WORD.test(text));
}

export function decideNotionWrite(input: NotionGateInput, env: NodeJS.ProcessEnv = process.env): NotionDecision {
	if (!notionGateEnabled(env) || !isMutatingNotionTool(input.toolName)) return { block: false };
	if (input.agentKind !== "main") return { block: true, reason: NOTION_BLOCK_REASON };
	if (input.recentUserTexts == null) return { block: true, reason: NOTION_BLOCK_REASON };
	if (mentionsNotion(input.recentUserTexts)) return { block: false };
	return { block: true, reason: NOTION_BLOCK_REASON };
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => {
			if (typeof part === "string") return part;
			if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
			return "";
		})
		.join("\n");
}

function userText(entry: unknown): string | null {
	if (!entry || typeof entry !== "object") return null;
	const row = entry as { type?: string; message?: { role?: string; content?: unknown } };
	if (row.type !== "message" || row.message?.role !== "user") return null;
	return textOf(row.message.content);
}

export function recentUserTexts(entries: Iterable<unknown> | null | undefined): string[] | undefined {
	if (entries == null || typeof entries[Symbol.iterator] !== "function") return undefined;
	const texts: string[] = [];
	for (const entry of entries) {
		const text = userText(entry);
		if (text != null) texts.push(text);
	}
	return texts.slice(-USER_LOOKBACK);
}

function readEntries(sessionManager: unknown): Iterable<unknown> | undefined {
	if (!sessionManager || typeof sessionManager !== "object") return undefined;
	const sm = sessionManager as {
		getBranch?: () => Iterable<unknown>;
		getEntries?: () => Iterable<unknown>;
		entries?: Iterable<unknown>;
	};
	if (typeof sm.getBranch === "function") return sm.getBranch();
	if (typeof sm.getEntries === "function") return sm.getEntries();
	if (sm.entries != null && typeof sm.entries[Symbol.iterator] === "function") return sm.entries;
	return undefined;
}

function commandBlob(toolName: string, input: unknown): string | null {
	if ((toolName !== "bash" && toolName !== "write") || !input || typeof input !== "object") return null;
	const rec = input as Record<string, unknown>;
	const value = toolName === "bash" ? rec.command : (rec.path ?? rec.file_path ?? rec.filePath);
	return typeof value === "string" ? value : null;
}

export function notionToolName(toolName: string, input: unknown): string {
	if (isMutatingNotionTool(toolName)) return toolName;
	const blob = commandBlob(toolName, input);
	if (!blob) return toolName;
	for (const match of blob.matchAll(NOTION_TOKEN)) {
		if (isMutatingNotionTool(match[0])) return match[0];
	}
	return toolName;
}

type ToolEvent = { toolName?: string; input?: unknown; args?: unknown };
type GateCtx = { agent?: { kind?: string }; sessionManager?: unknown };

export default function (pi: ExtensionAPI): void {
	pi.on("tool_call", (event: ToolEvent, ctx: GateCtx) => {
		try {
			if (!notionGateEnabled()) return;
			const toolName = notionToolName(event?.toolName ?? "", event?.input ?? event?.args);
			if (!isMutatingNotionTool(toolName)) return;
			let texts: string[] | undefined;
			try {
				texts = recentUserTexts(readEntries(ctx?.sessionManager));
			} catch {
				texts = undefined;
			}
			const decision = decideNotionWrite({
				toolName,
				agentKind: ctx?.agent?.kind,
				recentUserTexts: texts,
			});
			if (decision.block) return decision;
		} catch {
			return { block: true, reason: NOTION_BLOCK_REASON };
		}
	});
}
