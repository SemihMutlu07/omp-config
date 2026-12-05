import { describe, expect, test } from "bun:test";
import activate from "./tldraw-style-gate.js";

type Check = (event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block: boolean; reason: string } | undefined>;

function checkWithGate() {
	const handlers = new Map<string, Check>();
	activate({ on: (event: string, handler: Check) => { handlers.set(event, handler); } } as Parameters<typeof activate>[0]);
	return (toolName: string, input: Record<string, unknown>) => handlers.get("tool_call")!({ toolName, input });
}

describe("tldraw preflight", () => {
	test("blocks an OMP-registered board edit without a page", async () => {
		const result = await checkWithGate()("mcp__tldraw_apply_ops", { ops: [] });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("explicit-page");
	});

	test("blocks comments sent through the connector adapter", async () => {
		const result = await checkWithGate()("mcp", { server: "tldraw", tool: "write_comment", args: {} });
		expect(result?.reason).toContain("no-agent-comment");
		const direct = await checkWithGate()("mcp__tldraw__write_comment", {});
		expect(direct?.reason).toContain("no-agent-comment");
	});

	test("allows an explicit page and leaves the Office API and other connectors alone", async () => {
		const check = checkWithGate();
		expect(await check("mcp__tldraw", { tool: "apply_ops", args: { page: "page:work", ops: [] } })).toBeUndefined();
		expect(await check("bash", { command: "node tq.mjs POST /api/doc/board/exec" })).toBeUndefined();
		expect(await check("mcp", { server: "notion", tool: "tldraw_search", args: {} })).toBeUndefined();
	});
});
