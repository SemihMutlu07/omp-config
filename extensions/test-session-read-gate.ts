import { describe, expect, test } from "bun:test";
import extension, {
	isIncompleteSessionRead,
	pageWasCut,
	sessionReadTarget,
	spanFromPath,
	textOf,
} from "./session-read-gate.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

function handlers() {
	const registered = new Map<string, Handler>();
	extension({
		on(event: string, callback: Handler) {
			registered.set(event, callback);
		},
	} as never);
	return registered;
}

describe("session read target", () => {
	test("history is always a session summary", () => {
		const target = sessionReadTarget("read", { path: "history://01a1d238-d453" });
		expect(target?.key).toBe("session:01a1d238");
		expect(target?.recover).toContain("--full --session 01a1d238");
	});

	test("a session jsonl is a session read", () => {
		const target = sessionReadTarget("read", {
			path: "/home/semihmutlu/.omp/agent/sessions/x/01a1da4c-0f79-7030-850f-0681d5fc379c.jsonl",
		});
		expect(target?.key).toBe("session:01a1da4c");
	});

	test("unrelated grep is ignored", () => {
		expect(sessionReadTarget("grep", { path: "/home/semihmutlu/dev/brik", pattern: "truncated" })).toBeNull();
	});
	test("reading the script source is not a session read", () => {
		expect(
			sessionReadTarget("read", {
				path: "/home/semihmutlu/.agents/skills/analyze-sessions/scripts/show_session.py",
			}),
		).toBeNull();
	});
});

describe("incomplete detection", () => {
	test("default show_session is incomplete even without a cut marker", () => {
		expect(isIncompleteSessionRead("short", "python3 show_session.py --session 01a1d238")).toBe(true);
	});

	test("SESSION_COMPLETE is not itself a cut page", () => {
		expect(isIncompleteSessionRead("SESSION_COMPLETE /tmp/x.md\nbytes=1", "show_session.py --full --session 01a1d238")).toBe(false);
	});

	test("a cut page is incomplete", () => {
		expect(isIncompleteSessionRead("Some lines truncated to 512 bytes", "read /agent/sessions/a.jsonl")).toBe(true);
	});

	test("a numbered truncation quote is file content, not a cut page", () => {
		expect(pageWasCut("1991:[Some lines truncated to 768 bytes]")).toBe(false);
		expect(pageWasCut("[Some lines truncated to 512 bytes]")).toBe(true);
		expect(spanFromPath("/tmp/x.md:1-12:raw")).toEqual({ start: 1, end: 12 });
	});
});

describe("turn gate", () => {
	test("a truncated session read continues the turn once", () => {
		const registered = handlers();
		const result = registered.get("tool_result")?.(
			{
				toolName: "bash",
				input: { command: "python3 show_session.py --session 01a1d238" },
				content: [{ type: "text", text: "…[900 more chars elided]…" }],
			},
			{},
		) as { content: Array<{ text: string }> };
		expect(result.content.at(-1)?.text).toContain("INCOMPLETE SESSION READ");

		const stop = registered.get("session_stop")?.(
			{ stop_hook_active: false },
			{ agent: { kind: "main" } },
		) as { continue: boolean; additionalContext: string };
		expect(stop.continue).toBe(true);
		expect(stop.additionalContext).toContain("--full --session 01a1d238");
		expect(registered.get("session_stop")?.({ stop_hook_active: false }, { agent: { kind: "main" } })).toBeUndefined();
	});

	test("the index keeps the debt until the file is read", () => {
		const registered = handlers();
		const file = "/home/semihmutlu/.omp/agent/cache/session-reads/01a1d238.md";
		registered.get("tool_result")?.(
			{
				toolName: "bash",
				input: { command: "python3 show_session.py --full --session 01a1d238" },
				content: [{ type: "text", text: `SESSION_COMPLETE ${file}\nlines=12` }],
			},
			{},
		);
		const open = registered.get("session_stop")?.(
			{ stop_hook_active: false },
			{ agent: { kind: "main" } },
		) as { continue: boolean };
		expect(open.continue).toBe(true);

		const registered2 = handlers();
		registered2.get("tool_result")?.(
			{
				toolName: "bash",
				input: { command: "python3 show_session.py --full --session 01a1d238" },
				content: [{ type: "text", text: `SESSION_COMPLETE ${file}\nlines=12` }],
			},
			{},
		);
		registered2.get("tool_result")?.(
			{
				toolName: "read",
				input: { path: `${file}:1-12` },
				content: [{ type: "text", text: "full text" }],
			},
			{},
		);
		expect(registered2.get("session_stop")?.({ stop_hook_active: false }, { agent: { kind: "main" } })).toBeUndefined();
	});

	test("grep and a last-line read do not clear the debt", () => {
		const registered = handlers();
		const file = "/home/semihmutlu/.omp/agent/cache/session-reads/01a1d238.md";
		registered.get("tool_result")?.(
			{
				toolName: "bash",
				input: { command: "python3 show_session.py --full --session 01a1d238" },
				content: [{ type: "text", text: `SESSION_COMPLETE ${file}\nlines=1825` }],
			},
			{},
		);
		registered.get("tool_result")?.(
			{ toolName: "grep", input: { path: file, pattern: "x" }, content: [{ type: "text", text: "No matches" }] },
			{},
		);
		registered.get("tool_result")?.(
			{
				toolName: "read",
				input: { path: `${file}:1825-1825` },
				content: [{ type: "text", text: "last" }],
			},
			{},
		);
		const still = registered.get("session_stop")?.(
			{ stop_hook_active: false },
			{ agent: { kind: "main" } },
		) as { continue: boolean };
		expect(still.continue).toBe(true);
	});

	test("history debt and the export share one key", () => {
		const registered = handlers();
		const file = "/home/semihmutlu/.omp/agent/cache/session-reads/01a1d238.md";
		registered.get("tool_result")?.(
			{
				toolName: "read",
				input: { path: "history://01a1d238-d453" },
				content: [{ type: "text", text: "summary" }],
			},
			{},
		);
		registered.get("tool_result")?.(
			{
				toolName: "bash",
				input: { command: "python3 show_session.py --full --session 01a1d238" },
				content: [{ type: "text", text: `SESSION_COMPLETE ${file}\nlines=2` }],
			},
			{},
		);
		registered.get("tool_result")?.(
			{
				toolName: "read",
				input: { path: `${file}:1-2` },
				content: [{ type: "text", text: "full" }],
			},
			{},
		);
		expect(registered.get("session_stop")?.({ stop_hook_active: false }, { agent: { kind: "main" } })).toBeUndefined();
	});

	test("textOf joins text parts", () => {
		expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { text: "b" }])).toBe("a\nb");
	});
});
