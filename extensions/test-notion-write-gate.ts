import { afterEach, describe, expect, test } from "bun:test";
import extension, {
	NOTION_BLOCK_REASON,
	decideNotionWrite,
	type NotionGateInput,
} from "./notion-write-gate.js";

afterEach(() => {
	delete process.env.OMP_NOTION_GATE;
});

function gate(over: Partial<NotionGateInput> = {}, env?: NodeJS.ProcessEnv) {
	return decideNotionWrite(
		{
			toolName: "mcp__notion_create_pages",
			agentKind: "main",
			recentUserTexts: ["dosyayı düzelt"],
			...over,
		},
		env,
	);
}

describe("decideNotionWrite", () => {
	const cases: { name: string; input: Partial<NotionGateInput>; env?: NodeJS.ProcessEnv; block: boolean }[] = [
		{ name: "read tool allowed", input: { toolName: "read" }, block: false },
		{ name: "notion fetch allowed", input: { toolName: "mcp__notion_fetch" }, block: false },
		{ name: "notion-search allowed", input: { toolName: "notion-search" }, block: false },
		{ name: "notion-get-users allowed", input: { toolName: "notion-get-users" }, block: false },
		{ name: "notion_list_recent_pages allowed", input: { toolName: "notion_list_recent_pages" }, block: false },
		{ name: "create_pages with no notion in user msgs blocked", input: { recentUserTexts: ["kasa'ya yaz"] }, block: true },
		{
			name: "create_pages with notion in last message allowed",
			input: { recentUserTexts: ["önceki", "Notion'a yaz"] },
			block: false,
		},
		{
			name: "subagent blocked",
			input: { agentKind: "sub", recentUserTexts: ["notion'a yaz"] },
			block: true,
		},
		{ name: "unknown tool name allowed", input: { toolName: "mcp__notion_complete_mcp_setup" }, block: false },
		{
			name: "OMP_NOTION_GATE=0 allowed",
			input: { recentUserTexts: ["kasa"] },
			env: { OMP_NOTION_GATE: "0" },
			block: false,
		},
	];

	for (const row of cases) {
		test(row.name, () => {
			const decision = gate(row.input, row.env);
			expect(decision.block).toBe(row.block);
			if (row.block) expect(decision).toEqual({ block: true, reason: NOTION_BLOCK_REASON });
		});
	}

	test("notion only outside the last 3 messages stays blocked", () => {
		expect(gate({ recentUserTexts: ["notion", "a", "b", "c"] }).block).toBe(true);
	});

	test("notion in the 3rd-last message allows", () => {
		expect(gate({ recentUserTexts: ["eski", "notion", "a", "b"] }).block).toBe(false);
	});

	test("notional is not the word notion", () => {
		expect(gate({ recentUserTexts: ["notional plan"] }).block).toBe(true);
	});

	test("unreadable history fails closed", () => {
		expect(gate({ recentUserTexts: undefined }).block).toBe(true);
	});

	test("hyphen and underscore spellings are the same tool", () => {
		expect(gate({ toolName: "notion-create-pages", recentUserTexts: [] }).block).toBe(true);
		expect(gate({ toolName: "notion_update_page", recentUserTexts: ["notion"] }).block).toBe(false);
		expect(gate({ toolName: "mcp__notion__convert_page_to_skill", recentUserTexts: [] }).block).toBe(true);
	});
});

function user(text: string) {
	return { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

function harness() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	extension({
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as never);
	return handlers.get("tool_call")!;
}

describe("extension hook", () => {
	test("blocks create_pages when the branch has no notion", () => {
		const onTool = harness();
		const result = onTool(
			{ toolName: "mcp__notion_create_pages", input: {} },
			{ agent: { kind: "main" }, sessionManager: { getBranch: () => [user("kasa")] } },
		);
		expect(result).toEqual({ block: true, reason: NOTION_BLOCK_REASON });
	});

	test("allows create_pages when the last user message says notion", () => {
		const onTool = harness();
		const result = onTool(
			{ toolName: "notion-create-pages", input: {} },
			{ agent: { kind: "main" }, sessionManager: { getBranch: () => [user("notion")] } },
		);
		expect(result).toBeUndefined();
	});

	test("blocks a bash invocation of the tool", () => {
		const onTool = harness();
		const result = onTool(
			{ toolName: "bash", input: { command: "mcp__notion_create_pages '{}'" } },
			{ agent: { kind: "main" }, sessionManager: { getBranch: () => [user("devam")] } },
		);
		expect(result).toEqual({ block: true, reason: NOTION_BLOCK_REASON });
	});

	test("does not block a read, and fails closed when history throws", () => {
		const onTool = harness();
		expect(
			onTool({ toolName: "mcp__notion_fetch", input: {} }, { agent: { kind: "main" }, sessionManager: {} }),
		).toBeUndefined();
		expect(
			onTool(
				{ toolName: "mcp__notion_delete_pages", input: {} },
				{
					agent: { kind: "main" },
					sessionManager: {
						getBranch: () => {
							throw new Error("unread");
						},
					},
				},
			),
		).toEqual({ block: true, reason: NOTION_BLOCK_REASON });
	});

	test("OMP_NOTION_GATE=0 lets a subagent through", () => {
		process.env.OMP_NOTION_GATE = "0";
		const onTool = harness();
		expect(onTool({ toolName: "mcp__notion_create_pages" }, { agent: { kind: "sub" } })).toBeUndefined();
	});
});
