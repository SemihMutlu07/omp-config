import { afterEach, describe, expect, test } from "bun:test";
import extension, {
	PROOF_FOLLOW_UP,
	decideProof,
	resetProofReminders,
	type ProofInput,
} from "./proof-gate.js";

afterEach(() => {
	resetProofReminders();
	delete process.env.OMP_PROOF_GATE;
});

function proof(over: Partial<ProofInput> = {}): ProofInput {
	return {
		changedAfterIndex: 1,
		verifiedAfterIndex: null,
		finalText: "bitti",
		alreadyReminded: false,
		...over,
	};
}

describe("decideProof", () => {
	const cases: { name: string; input: ProofInput; remind: boolean }[] = [
		{
			name: "edit-then-bash => no reminder",
			input: proof({ changedAfterIndex: 0, verifiedAfterIndex: 1, finalText: "bitti" }),
			remind: false,
		},
		{
			name: "edit-then-done-claim => reminder",
			input: proof({ changedAfterIndex: 0, verifiedAfterIndex: null, finalText: "Bitti." }),
			remind: true,
		},
		{
			name: "read-only => none",
			input: proof({ changedAfterIndex: null, verifiedAfterIndex: null, finalText: "done" }),
			remind: false,
		},
		{
			name: "doğrulanmadı => none",
			input: proof({ finalText: "Bitti, doğrulanmadı." }),
			remind: false,
		},
		{
			name: "already reminded => none",
			input: proof({ alreadyReminded: true, finalText: "done" }),
			remind: false,
		},
	];

	for (const row of cases) {
		test(row.name, () => {
			const decision = decideProof(row.input);
			expect(decision.remind).toBe(row.remind);
			if (row.remind) expect(decision.message).toBe(PROOF_FOLLOW_UP);
		});
	}

	test("a question is not a done-claim", () => {
		expect(decideProof(proof({ finalText: "Bitti mi?" })).remind).toBe(false);
	});

	test("unverified and kontrol çalıştırmadım stay quiet", () => {
		expect(decideProof(proof({ finalText: "fixed, unverified" })).remind).toBe(false);
		expect(decideProof(proof({ finalText: "yaptım, kontrol çalıştırmadım" })).remind).toBe(false);
	});

	test("a check before the last write does not count", () => {
		expect(decideProof(proof({ changedAfterIndex: 2, verifiedAfterIndex: 1, finalText: "fixed" })).remind).toBe(true);
	});
});

type HookCtx = {
	agent: { kind: string };
	hasPendingMessages: () => boolean;
	sessionManager: { getSessionId: () => string };
};

function harness() {
	const sent: { content: unknown; options: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	extension({
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
		sendUserMessage(content: unknown, options: unknown) {
			sent.push({ content, options });
		},
	} as never);
	return { sent, handlers };
}

function ctxFor(kind: string, id: string, pending = false): HookCtx {
	return {
		agent: { kind },
		hasPendingMessages: () => pending,
		sessionManager: { getSessionId: () => id },
	};
}

function stop(text: string) {
	return { stop_hook_active: false, last_assistant_message: { content: [{ type: "text", text }] } };
}

describe("extension hook", () => {
	const cases: {
		name: string;
		kind: "main" | "sub";
		tools: { toolName: string; input?: unknown }[];
		text: string;
		priorReminder: boolean;
		expectReminder: boolean;
	}[] = [
		{
			name: "edit-then-bash => no reminder",
			kind: "main",
			tools: [
				{ toolName: "edit", input: { path: "a.ts" } },
				{ toolName: "bash", input: { command: "bun test ./test-proof-gate.ts" } },
			],
			text: "bitti",
			priorReminder: false,
			expectReminder: false,
		},
		{
			name: "edit-then-done-claim => reminder",
			kind: "main",
			tools: [{ toolName: "edit", input: { path: "a.ts" } }],
			text: "Bitti.",
			priorReminder: false,
			expectReminder: true,
		},
		{
			name: "read-only => none",
			kind: "main",
			tools: [{ toolName: "read", input: { path: "a.ts" } }],
			text: "done",
			priorReminder: false,
			expectReminder: false,
		},
		{
			name: "doğrulanmadı => none",
			kind: "main",
			tools: [{ toolName: "write", input: { path: "a.ts" } }],
			text: "Bitti, doğrulanmadı.",
			priorReminder: false,
			expectReminder: false,
		},
		{
			name: "already reminded => none",
			kind: "main",
			tools: [{ toolName: "edit", input: { path: "a.ts" } }],
			text: "done",
			priorReminder: true,
			expectReminder: false,
		},
		{
			name: "subagent => none",
			kind: "sub",
			tools: [{ toolName: "edit", input: { path: "a.ts" } }],
			text: "done",
			priorReminder: false,
			expectReminder: false,
		},
	];

	for (const row of cases) {
		test(row.name, () => {
			const { sent, handlers } = harness();
			const ctx = ctxFor(row.kind, row.name);
			const call = handlers.get("tool_call");
			const settle = handlers.get("session_stop");
			if (row.priorReminder) {
				call?.({ toolName: "edit", input: { path: "a.ts" } }, ctx);
				settle?.(stop("fixed"), ctx);
				sent.length = 0;
				handlers.get("agent_start")?.({}, ctx);
			}
			for (const tool of row.tools) call?.(tool, ctx);
			const result = settle?.(stop(row.text), ctx);
			expect(result).toBeUndefined();
			if (row.expectReminder) {
				expect(sent).toEqual([
					{
						content: PROOF_FOLLOW_UP,
						options: { deliverAs: "followUp", attribution: "user" },
					},
				]);
			} else {
				expect(sent).toEqual([]);
			}
		});
	}

	test("a writing bash is a change, not a check", () => {
		const { sent, handlers } = harness();
		const ctx = ctxFor("main", "bash-write");
		handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo x > /tmp/proof-gate-a.ts" } }, ctx);
		handlers.get("session_stop")?.(stop("fixed"), ctx);
		expect(sent).toHaveLength(1);
	});

	test("eval or lsp diagnostics after the edit is a check", () => {
		for (const tool of [
			{ toolName: "eval", input: { code: "1+1" } },
			{ toolName: "lsp", input: { action: "diagnostics", file: "a.ts" } },
		]) {
			const { sent, handlers } = harness();
			const ctx = ctxFor("main", tool.toolName);
			handlers.get("tool_call")?.({ toolName: "ast_edit", input: { path: "a.ts" } }, ctx);
			handlers.get("tool_call")?.(tool, ctx);
			handlers.get("session_stop")?.(stop("completed"), ctx);
			expect(sent).toEqual([]);
		}
	});

	test("does not queue when continue-guard already has a follow-up or open todos", () => {
		const { sent, handlers } = harness();
		const pending = ctxFor("main", "pending", true);
		handlers.get("tool_call")?.({ toolName: "edit", input: { path: "a.ts" } }, pending);
		handlers.get("session_stop")?.(stop("bitti"), pending);
		expect(sent).toEqual([]);

		const todos = ctxFor("main", "todos");
		handlers.get("tool_result")?.(
			{ toolName: "todo", isError: false, details: { phases: [{ tasks: [{ status: "pending" }] }] } },
			todos,
		);
		handlers.get("tool_call")?.({ toolName: "edit", input: { path: "a.ts" } }, todos);
		handlers.get("session_stop")?.(stop("bitti"), todos);
		expect(sent).toEqual([]);
	});

	test("OMP_PROOF_GATE=0 sends nothing", () => {
		process.env.OMP_PROOF_GATE = "0";
		const { sent, handlers } = harness();
		const ctx = ctxFor("main", "disabled");
		handlers.get("tool_call")?.({ toolName: "edit", input: { path: "a.ts" } }, ctx);
		handlers.get("session_stop")?.(stop("ready"), ctx);
		expect(sent).toEqual([]);
	});
});
