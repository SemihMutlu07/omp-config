/**
 * tldraw style gate (UI-03d). Port of ~/.pi/agent/extensions/tldraw-style-gate.ts.
 *
 * Live board edits (tq.mjs or /api/doc/.../exec, /api/docs/create) are snapshotted
 * before the bash call and checked with style-check.mjs --since after it. Only
 * shapes that call added or changed are judged. A failing check (exit 1) is
 * appended to the tool result as an error the agent must fix before saying done.
 * Semih's shapes and untouched legacy content are never selected for that check.
 *
 * A whole .tldr the agent writes (write tool, or a bash `>` / tee overwrite) is
 * checked read-only with --file. .tldraw zips are not read. MCP writes that
 * already fail mcp-args-check are blocked before they reach the board.
 *
 * Main agent only. Unrelated tools are never blocked. Handlers never throw.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHECK = path.join(os.homedir(), ".agents/skills/canvas-coauthor/scripts/style-check.mjs");
const MCP_CHECK = path.join(os.homedir(), ".agents/skills/canvas-coauthor/scripts/mcp-args-check.mjs");

type McpCheck = { checkMcpArgs: (tool: string, args: unknown) => unknown[]; report: (v: unknown[]) => string };
let mcpCheck: Promise<McpCheck | null> | undefined;
const loadMcpCheck = () =>
	(mcpCheck ??= import(pathToFileURL(MCP_CHECK).href).catch(() => null) as Promise<McpCheck | null>);

const EDIT = /\/api\/doc\/[^\s'"]+\/exec|\/api\/docs\/create|tq\.mjs["']?\s+POST\s+["']?\/api\/doc/;
const TLDR_OVERWRITE =
	/(?:tee\s+|(?<![0-9&>])>)\s*['"]?([^\s'"`;|&]+\.tldr)\b/i

const FIX =
	'Bu çağrının eklediği şekiller Semih\'in varsayılan tldraw sentez diline uymuyor. Düzeltmeden "bitti" deme: sans/serif/mono (draw yok), en az m boyut, kısa tek tip kart (≤85 kar), anlamlı durum rengi (sarı yalnız Semih), ajan sticky yok (yorum pini), elbow ok; ayrıntıyı yan .md dosyasına yaz. Kural: ~/.agents/skills/canvas-coauthor/SKILL.md';

export type GateDecision =
	| { kind: "skip" }
	| { kind: "mcp"; tool: string; args: unknown }
	| { kind: "snapshot" }
	| { kind: "file"; path: string };

export function isMainAgent(kind: string | undefined): boolean {
	return kind === "main";
}

/** tldraw.com MCP call through the adapter (`mcp`, `mcp__tldraw`) or direct `tldraw_*` / `mcp__tldraw__*` tools. */
export function tldrawMcpCall(toolName: string, input: Record<string, unknown>): { tool: string; args: unknown } | null {
	if (toolName.startsWith("mcp__tldraw__")) return { tool: toolName.slice("mcp__tldraw__".length), args: input };
	if (toolName.startsWith("tldraw_")) return { tool: toolName, args: input };
	if (toolName === "mcp__tldraw" && typeof input.tool === "string") return { tool: input.tool, args: input.args };
	if (toolName === "mcp" && typeof input.tool === "string" && (input.server === "tldraw" || /tldraw/i.test(input.tool)))
		return { tool: input.tool, args: input.args };
	return null;
}

/** Plain path of a whole-file .tldr write. Zips and hashline wrappers are not file-mode targets. */
export function tldrWritePath(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let file = value.trim();
	const wrapped = file.match(/^\[(.+)#([0-9A-Fa-f]{4})\]$/);
	if (wrapped) file = wrapped[1];
	if (!file || file.includes("\0")) return null;
	const base = file.split(/[?#]/)[0];
	if (!base.toLowerCase().endsWith(".tldr")) return null;
	return file;
}

/** Destination of a bash overwrite (`>` or tee) of a .tldr. Reads and `2>` are not writes. */
export function bashTldrOverwrite(command: string): string | null {
	if (command.includes("style-check.mjs")) return null;
	const match = command.match(TLDR_OVERWRITE);
	const file = match?.[1];
	return file ? tldrWritePath(file) : null;
}

/**
 * When this tool call needs a style check. Skip is the default: unrelated
 * tools are never selected, and only the main agent is checked.
 */
export function decideWhenToCheck(toolName: string, input: unknown, agentKind: string | undefined): GateDecision {
	if (!isMainAgent(agentKind)) return { kind: "skip" };
	const args =
		input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
	const mcp = tldrawMcpCall(toolName, args);
	if (mcp) return { kind: "mcp", tool: mcp.tool, args: mcp.args };
	if (toolName === "bash") {
		const command = String(args.command ?? "");
		if (EDIT.test(command) && !command.includes("style-check.mjs")) return { kind: "snapshot" };
		const written = bashTldrOverwrite(command);
		if (written) return { kind: "file", path: written };
		return { kind: "skip" };
	}
	if (toolName === "write") {
		const file = tldrWritePath(args.path ?? args.file_path ?? args.filePath);
		if (file) return { kind: "file", path: file };
	}
	return { kind: "skip" };
}

/** style-check exit 1 is a violation. 0 is clean. 2 (down, usage, unreadable) stays silent. */
export function shouldReportStyleFailure(exitCode: number): boolean {
	return exitCode === 1;
}

type Content = { type?: string; text?: string };
type GateCtx = {
	agent?: { kind?: string };
	cwd?: string;
	signal?: AbortSignal;
	ui?: { notify?: (message: string, level?: string) => void };
};

function run(args: string[], signal?: AbortSignal): Promise<{ code: number; out: string }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number; out: string }>();
	if (signal?.aborted) {
		resolve({ code: 2, out: "" });
		return promise;
	}
	try {
		execFile("node", [CHECK, ...args], { timeout: 30_000, maxBuffer: 1 << 20, signal }, (error, stdout, stderr) => {
			let code = 0;
			if (error) {
				code = 2;
				if ("code" in error && typeof error.code === "number") code = error.code;
			}
			resolve({ code, out: `${stdout ?? ""}${stderr ?? ""}`.trim() });
		});
	} catch {
		resolve({ code: 2, out: "" });
	}
	return promise;
}

function note(content: unknown, out: string) {
	const prior: Content[] = Array.isArray(content) ? content : [];
	return {
		content: [...prior, { type: "text" as const, text: `\n\n${out}\n${FIX}` }],
		isError: true,
	};
}

function notify(ctx: GateCtx | undefined, message: string) {
	try {
		ctx?.ui?.notify?.(message, "warning");
	} catch {
		/* advisory only */
	}
}

export default function (pi: ExtensionAPI) {
	const snapshots = new Map<string, string>();

	pi.on("tool_call", async (event, ctx: GateCtx) => {
		try {
			if (!isMainAgent(ctx?.agent?.kind)) return;
			const decision = decideWhenToCheck(event.toolName, event.input, ctx?.agent?.kind);
			if (decision.kind === "mcp") {
				const checker = await loadMcpCheck();
				const violations = checker ? checker.checkMcpArgs(decision.tool, decision.args) : [];
				if (checker && violations.length) {
					notify(ctx, "tldraw stil kapısı: MCP çağrısı durduruldu");
					return { block: true, reason: checker.report(violations) };
				}
				return;
			}
			if (decision.kind !== "snapshot" || !event.toolCallId || !fs.existsSync(CHECK)) return;
			const file = path.join(os.tmpdir(), `tldraw-style-${String(event.toolCallId).replace(/[^\w.-]/g, "_")}.json`);
			const { code } = await run(["--snapshot", file], ctx?.signal);
			if (code === 0) snapshots.set(event.toolCallId, file);
		} catch {
			return;
		}
	});

	pi.on("tool_result", async (event, ctx: GateCtx) => {
		try {
			if (!isMainAgent(ctx?.agent?.kind)) return;
			const snap = event.toolCallId ? snapshots.get(event.toolCallId) : undefined;
			if (snap && event.toolCallId) {
				snapshots.delete(event.toolCallId);
				const { code, out } = await run(["--since", snap], ctx?.signal);
				fs.rm(snap, { force: true }, () => {});
				if (!shouldReportStyleFailure(code)) return;
				notify(ctx, "tldraw stil kapısı: FAIL — onaylı stil dışı şekil");
				return note(event.content, out);
			}
			const decision = decideWhenToCheck(event.toolName, event.input, ctx?.agent?.kind);
			if (decision.kind !== "file" || event.isError || !fs.existsSync(CHECK)) return;
			const file = path.isAbsolute(decision.path) ? decision.path : path.resolve(ctx?.cwd ?? process.cwd(), decision.path);
			if (!fs.existsSync(file)) return;
			const { code, out } = await run(["--file", file], ctx?.signal);
			if (!shouldReportStyleFailure(code)) return;
			notify(ctx, "tldraw stil kapısı: FAIL — .tldr stil dışı");
			return note(event.content, out);
		} catch {
			return;
		}
	});

	pi.on("session_shutdown", () => {
		for (const file of snapshots.values()) fs.rm(file, { force: true }, () => {});
		snapshots.clear();
	});
}
