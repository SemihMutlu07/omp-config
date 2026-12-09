/** Preflight for the optional tldraw.com connector. Office uses editor lints and a screenshot. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Preflight = {
	checkMcpCall: (tool: string, args: unknown) => unknown[];
	formatReport: (violations: unknown[]) => string;
};

const PREFLIGHT = join(homedir(), ".agents/skills/chat-canvas/scripts/mcp-preflight.mjs");

function connectorCall(name: string, input: Record<string, unknown>) {
	if (name.startsWith("mcp__tldraw__") || name.startsWith("tldraw_")) return { tool: name, args: input };
	if (name.startsWith("mcp__tldraw_")) return { tool: name.slice("mcp__tldraw_".length), args: input };
	if (typeof input.tool !== "string") return;
	if (name === "mcp__tldraw" || (name === "mcp" && input.server === "tldraw")) {
		return { tool: input.tool, args: input.args };
	}
}

export default function activate(pi: ExtensionAPI) {
	let preflight: Preflight | undefined;
	pi.on("tool_call", async (event) => {
		const call = connectorCall(event.toolName, (event.input ?? {}) as Record<string, unknown>);
		if (!call) return;
		try {
			// The checker is installed in the current user's home, not in this checkout.
			preflight ??= (await import(pathToFileURL(PREFLIGHT).href)) as Preflight;
		} catch {
			return { block: true, reason: `tldraw MCP preflight unavailable: ${PREFLIGHT}. Office does not require MCP.` };
		}
		const violations = preflight.checkMcpCall(call.tool, call.args);
		if (violations.length) return { block: true, reason: preflight.formatReport(violations) };
	});
}
