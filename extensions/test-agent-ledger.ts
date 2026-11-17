import { describe, expect, test } from "bun:test";
import { checkResult, classifyUserText, isCheckCommand, mask, payloadSizes, type Run, verdictOf } from "./agent-ledger";

const run = (over: Partial<Run> = {}): Run => ({ intent: "x", started: 0, edits: 0, lastEdit: 0, checks: [], files: [], ...over });

describe("verdictOf", () => {
	test("a claim with an edit and no check is not verified", () => {
		expect(verdictOf(run({ edits: 1, lastEdit: 10 }), "Done, all tests pass.").verdict).toBe("REPORTED_DONE");
	});
	test("a failing check after the last edit is FAILED even when the agent says done", () => {
		const r = run({ edits: 1, lastEdit: 10, checks: [{ t: 20, cmd: "bun test", exit: 1, result: "fail" }] });
		expect(verdictOf(r, "Bitti, testler geçti.").verdict).toBe("FAILED");
	});
	test("a passing check after the last edit is VERIFIED with its evidence", () => {
		const r = run({ edits: 1, lastEdit: 10, checks: [{ t: 5, cmd: "bun test", exit: 1, result: "fail" }, { t: 20, cmd: "bun test", exit: 0, result: "pass" }] });
		const v = verdictOf(r, "done");
		expect(v.verdict).toBe("VERIFIED");
		expect(v.evidence?.t).toBe(20);
	});
	test("an edit after a passing check drops back to REPORTED_DONE", () => {
		const r = run({ edits: 2, lastEdit: 30, checks: [{ t: 20, cmd: "bun test", exit: 0, result: "pass" }] });
		expect(verdictOf(r, "done").verdict).toBe("REPORTED_DONE");
	});
	test("a reported blocker is BLOCKED", () => {
		expect(verdictOf(run(), "STATUS: BLOCKED — no token").verdict).toBe("BLOCKED");
	});
});

describe("checks", () => {
	test("test runners are checks, plain commands are not", () => {
		expect(isCheckCommand("cd x && bun test foo.ts")).toBe(true);
		expect(isCheckCommand("python3 -m pytest -q")).toBe(true);
		expect(isCheckCommand("ls -la")).toBe(false);
	});
	test("a failing exit footer is a failure", () => {
		expect(checkResult("bun test", "1 fail\n\nCommand exited with code 1", true).result).toBe("fail");
	});
	test("a pipe that hides a missing test runner is not a pass", () => {
		expect(checkResult("python3 -m pytest -q 2>&1 | tail -30", "/usr/bin/python3: No module named pytest\n", false).result).toBe("fail");
		expect(checkResult("bun test | tail -3", "done\n", false).result).toBe("unknown");
		expect(checkResult("bun test | tail -3", " 10 pass\n 0 fail\n", false).result).toBe("pass");
	});
});

describe("context parts", () => {
	test("Kasa, notices and plain prompts are told apart", () => {
		expect(classifyUserText("Kasa reference data — local vault /x\n...")).toBe("kasa");
		expect(classifyUserText("<system-reminder>x</system-reminder>")).toBe("notice");
		expect(classifyUserText("fix the bug")).toBe("user");
	});
	test("an Anthropic payload is split into its parts", () => {
		const p = payloadSizes({
			system: [{ type: "text", text: 'base <file path="/a/AGENTS.md">rules</file>' }],
			tools: [{ name: "read" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Kasa reference data — local vault\nnote" }] },
				{ role: "user", content: "hello" },
				{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "read", input: {} }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "file" }] },
			],
		});
		expect(Object.keys(p.sizes).sort()).toEqual(["instructions", "kasa", "system", "tool_call", "tool_result", "tools", "user"]);
		expect(p.messages).toBe(4);
	});
});

test("secrets are masked", () => {
	expect(mask("key sk-abcdefghijklmnopqrstuv end")).not.toContain("abcdefghijkl");
	expect(mask('api_key="hunter2hunter2"')).toContain("«masked»");
});
