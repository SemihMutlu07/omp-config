import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import extension, {
	checkResult,
	classifyUserText,
	isCheckCommand,
	ledgerDir,
	mask,
	payloadSizes,
	redactedPayload,
	type Run,
	VERIFICATION_SCOPE,
	verdictOf,
} from "./agent-ledger";

const run = (over: Partial<Run> = {}): Run => ({ intent: "x", started: 0, edits: 0, lastEdit: 0, lastSideEffect: 0, checks: [], files: [], ...over });
const passDetails = { trace: { status: 0 } };
const failDetails = { exitCode: 1, trace: { status: 1 } };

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
	test("an unrelated bash -n pass does not clear a project test failure", () => {
		const r = run({
			checks: [
				{ t: 2, cmd: "python3 -m pytest -q", cwd: "/proj", exit: 1, result: "fail" },
				{ t: 3, cmd: "bash -n file.sh", cwd: "/proj", exit: 0, result: "pass" },
			],
		});
		expect(verdictOf(r, "done").verdict).toBe("FAILED");
	});
	test("a pass in another cwd does not clear the failure", () => {
		const r = run({
			checks: [
				{ t: 2, cmd: "bun test", cwd: "/proj", exit: 1, result: "fail" },
				{ t: 3, cmd: "bun test", cwd: "/other", exit: 0, result: "pass" },
			],
		});
		expect(verdictOf(r, "done").verdict).toBe("FAILED");
	});
	test("the same check pass recovers after a failure", () => {
		const r = run({
			checks: [
				{ t: 2, cmd: "bun test", cwd: "/proj", exit: 1, result: "fail" },
				{ t: 4, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" },
			],
		});
		expect(verdictOf(r, "done").verdict).toBe("VERIFIED");
	});
	test("an unknown check is not filtered out", () => {
		const r = run({
			checks: [
				{ t: 2, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" },
				{ t: 3, cmd: "bun test | tail -3", cwd: "/proj", exit: null, result: "unknown" },
			],
		});
		expect(verdictOf(r, "done").verdict).not.toBe("VERIFIED");
	});
	test("a later shell side effect invalidates a pass until the same check passes again", () => {
		const stale = run({ checks: [{ t: 2, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" }], lastSideEffect: 3 });
		expect(verdictOf(stale, "done").verdict).not.toBe("VERIFIED");
		const recovered = run({
			lastSideEffect: 3,
			checks: [
				{ t: 2, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" },
				{ t: 4, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" },
			],
		});
		expect(verdictOf(recovered, "done").verdict).toBe("VERIFIED");
	});
});

describe("checks", () => {
	test("executed runners are checks; argument echoes are not", () => {
		expect(isCheckCommand("cd x && bun test foo.ts")).toBe(true);
		expect(isCheckCommand("python3 -m pytest -q")).toBe(true);
		expect(isCheckCommand("pytest")).toBe(true);
		expect(isCheckCommand("ls -la")).toBe(false);
		expect(isCheckCommand("echo pytest")).toBe(false);
		expect(isCheckCommand('echo "pytest"')).toBe(false);
		expect(isCheckCommand("echo 'bun test'")).toBe(false);
		expect(isCheckCommand("pytest $FILE")).toBe(false);
	});
	test("a tool error is a failure even when stdout says exit 0", () => {
		expect(checkResult("bun test", "exit code: 0\n\nCommand exited with code 1", true).result).toBe("fail");
		expect(checkResult("bun test", "exit code: 0\nall passed", true, passDetails).result).toBe("fail");
	});
	test("swallowed exits, pipes, and background starts are not passes", () => {
		expect(checkResult("pytest >/dev/null 2>&1 || true", "", false, passDetails).result).toBe("unknown");
		expect(checkResult("python3 -m pytest -q 2>&1 | tail -30", "No module named pytest\n", false).result).toBe("unknown");
		expect(checkResult("bun test | tail -3", " 10 pass\n 0 fail\n", false, passDetails).result).toBe("unknown");
		expect(checkResult("pytest", "Backgrounded as job bg_1", false, { async: { state: "running", jobId: "bg_1" }, trace: { status: 0 } }).result).toBe("unknown");
		expect(checkResult("pytest", "", false).result).toBe("unknown");
	});
	test("a plain completed check uses structured exit, not stdout", () => {
		expect(checkResult("pytest", "exit code: 1\nFAILED", false, passDetails).result).toBe("pass");
		expect(checkResult("bun test", "10 pass\n", false, passDetails).result).toBe("pass");
		expect(checkResult("python3 -m pytest -q", "1 failed", false, failDetails).result).toBe("fail");
		expect(checkResult("bun test", "ok", true, failDetails).result).toBe("fail");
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
	expect(mask('api_key="hunter2hunter2"')).not.toContain("hunter2hunter2");
	expect(mask("Authorization: Bearer hunter2hunter2")).not.toContain("hunter2hunter2");
});

test("payload values are redacted before JSON serialization", () => {
	const payload = {
		messages: [{ content: 'api_key="hunter2hunter2"\nAuthorization: Bearer hunter2hunter2' }],
		headers: { Authorization: "Bearer hunter2hunter2" },
		api_key: "hunter2hunter2",
	};
	const saved = redactedPayload(payload);
	expect(saved).not.toContain("hunter2hunter2");
	expect(saved).toContain("«masked»");
	expect(JSON.stringify(payload)).toContain("hunter2hunter2");
});

type Handler = (event: unknown, ctx: unknown) => unknown;

function boot(): Map<string, Handler> {
	const handlers = new Map<string, Handler>();
	extension({
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
	} as never);
	return handlers;
}

function exec(command: string, cwd: string): { exit: number; text: string } {
	const ran = spawnSync("bash", ["-lc", command], { cwd, encoding: "utf8", timeout: 20000 });
	return { exit: ran.status ?? 1, text: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
}

test("extension runtime records real passes, failures, and the reviewer counterexamples", () => {
	const prev = process.env.XDG_STATE_HOME;
	const root = mkdtempSync(join(tmpdir(), "ledger-rt-"));
	const state = join(root, "state");
	const proj = join(root, "proj");
	process.env.XDG_STATE_HOME = state;
	try {
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "ok.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n");
		writeFileSync(join(proj, "bad.test.ts"), "import { expect, test } from 'bun:test'; test('bad', () => expect(1).toBe(2));\n");
		writeFileSync(join(proj, "test_ok.py"), "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1, 1)\n");
		writeFileSync(join(proj, "test_bad.py"), "import unittest\nclass T(unittest.TestCase):\n    def test_bad(self):\n        self.assertEqual(1, 2)\n");
		const pytest = spawnSync("python3", ["-c", "import pytest"], { encoding: "utf8" }).status === 0;
		const pyPass = pytest ? "python3 -m pytest -q test_ok.py" : "python3 -m unittest test_ok";
		const pyFail = pytest ? "python3 -m pytest -q test_bad.py" : "python3 -m unittest test_bad";
		const handlers = boot();
		const session = "runtime-test";
		const ctx = {
			cwd: proj,
			agent: { kind: "main", name: "main" },
			model: { id: "grok-4.7", provider: "xai" },
			sessionManager: { getSessionId: () => session, getSessionFile: () => undefined },
		};
		const dir = ledgerDir();
		const statusPath = join(dir, `${session}.json`);
		const readStatus = () => JSON.parse(readFileSync(statusPath, "utf8")) as { verdict: string; checks: { cmd: string; result: string; exit: number | null }[]; requests: number; verification_scope: string };
		const events = () => readFileSync(join(dir, `${session}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { k?: string; purpose?: string; result?: string });
		const start = (prompt = "prove") => handlers.get("before_agent_start")?.({ prompt }, ctx);
		const finish = (claim = "done") => handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: claim }] }, ctx);
		const tool = (command: string, text: string, isError: boolean, details: Record<string, unknown>) =>
			handlers.get("tool_result")?.({ toolName: "bash", input: { command }, content: [{ type: "text", text }], isError, details }, ctx);

		start();
		const bunPass = exec("bun test ok.test.ts", proj);
		expect(bunPass.exit).toBe(0);
		tool("bun test ok.test.ts", bunPass.text, false, { trace: { status: bunPass.exit }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("VERIFIED");
		expect(readStatus().checks.at(-1)?.result).toBe("pass");
		expect(readStatus().checks.at(-1)?.exit).toBe(0);

		start();
		const bunFail = exec("bun test bad.test.ts", proj);
		expect(bunFail.exit).not.toBe(0);
		tool("bun test bad.test.ts", bunFail.text, true, { exitCode: bunFail.exit, trace: { status: bunFail.exit }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("FAILED");
		expect(readStatus().checks.at(-1)?.result).toBe("fail");

		start();
		const pyOk = exec(pyPass, proj);
		expect(pyOk.exit).toBe(0);
		tool(pyPass, pyOk.text, false, { trace: { status: pyOk.exit }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("VERIFIED");

		start();
		const pyBad = exec(pyFail, proj);
		expect(pyBad.exit).not.toBe(0);
		tool(pyFail, pyBad.text, true, { exitCode: pyBad.exit, trace: { status: pyBad.exit }, cwd: proj });
		tool("bash -n ok.test.ts", "", false, { trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("FAILED");

		start();
		writeFileSync(join(proj, "recover.test.ts"), "import { expect, test } from 'bun:test'; test('bad', () => expect(1).toBe(2));\n");
		const recoverFail = exec("bun test recover.test.ts", proj);
		expect(recoverFail.exit).not.toBe(0);
		tool("bun test recover.test.ts", recoverFail.text, true, { exitCode: recoverFail.exit, trace: { status: recoverFail.exit }, cwd: proj });
		writeFileSync(join(proj, "recover.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n");
		const recoverPass = exec("bun test recover.test.ts", proj);
		expect(recoverPass.exit).toBe(0);
		tool("bun test recover.test.ts", recoverPass.text, false, { trace: { status: recoverPass.exit }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("VERIFIED");
		expect(readStatus().checks.at(-1)?.cmd).toBe("bun test recover.test.ts");
		expect(readStatus().checks.at(-1)?.result).toBe("pass");

		start();
		tool("bun test ok.test.ts", bunPass.text, false, { trace: { status: 0 }, cwd: proj });
		tool("bun test | tail -3", " 10 pass\n 0 fail\n", false, { trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).not.toBe("VERIFIED");

		start();
		tool("bun test ok.test.ts", bunPass.text, false, { trace: { status: 0 }, cwd: proj });
		const mutated = exec("printf 'changed\\n' > source.ts", proj);
		expect(mutated.exit).toBe(0);
		tool("printf 'changed\\n' > source.ts", mutated.text, false, { trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).not.toBe("VERIFIED");
		expect(readFileSync(join(proj, "source.ts"), "utf8")).toContain("changed");

		start();
		tool("echo pytest", "pytest\n", false, { trace: { status: 0 }, cwd: proj });
		tool('echo "pytest"', "pytest\n", false, { trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).not.toBe("VERIFIED");

		start();
		tool("pytest >/dev/null 2>&1 || true", "", false, { trace: { status: 0 }, cwd: proj });
		tool("pytest", "Backgrounded as job bg_1", false, { async: { state: "running", jobId: "bg_1", type: "bash" }, trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).not.toBe("VERIFIED");

		start();
		tool("bun test", "exit code: 0\n\nCommand exited with code 1", true, { trace: { status: 0 }, cwd: proj });
		finish();
		expect(readStatus().verdict).toBe("FAILED");

		start();
		handlers.get("before_provider_request")?.(
			{
				payload: {
					tools: [],
					messages: [{ role: "user", content: 'api_key="hunter2hunter2"\nAuthorization: Bearer hunter2hunter2' }],
					api_key: "hunter2hunter2",
				},
			},
			ctx,
		);
		const noTools = events().filter((event) => event.k === "request");
		expect(noTools).toHaveLength(1);
		expect(noTools[0]?.purpose).toBe("unknown");
		const savedNoTools = readFileSync(join(dir, `${session}.last-request.json`), "utf8");
		expect(savedNoTools).not.toContain("hunter2hunter2");
		expect(savedNoTools).toContain("«masked»");

		ctx.model = { id: "fallback-model", provider: "other" };
		handlers.get("before_provider_request")?.({ payload: { tools: [{ name: "read" }], messages: [{ role: "user", content: "fallback-body" }] } }, ctx);
		const requests = events().filter((event) => event.k === "request");
		expect(requests).toHaveLength(2);
		expect(requests.every((event) => event.purpose === "unknown")).toBe(true);
		const savedFallback = readFileSync(join(dir, `${session}.last-request.json`), "utf8");
		expect(savedFallback).toContain("fallback-body");
		expect(savedFallback).not.toContain("hunter2hunter2");
		expect(readStatus().requests).toBe(2);
		expect(readStatus().verification_scope).toBe(VERIFICATION_SCOPE);

		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(statusPath).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, `${session}.last-request.json`)).mode & 0o777).toBe(0o600);
		expect(pytest ? "pytest" : "unittest").toMatch(/pytest|unittest/);
	} finally {
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);

function withLedger(
	session: string,
	body: (
		handlers: Map<string, Handler>,
		ctx: { cwd: string; agent: { kind: string; name: string }; model: { id: string; provider: string }; sessionManager: { getSessionId: () => string; getSessionFile: () => undefined } },
		readStatus: () => { verdict: string; checks: { cmd: string; cwd?: string; result: string; exit: number | null }[]; requests: number },
		events: () => { k?: string; purpose?: string }[],
	) => void,
) {
	const prev = process.env.XDG_STATE_HOME;
	const root = mkdtempSync(join(tmpdir(), "ledger-f-"));
	process.env.XDG_STATE_HOME = join(root, "state");
	try {
		const handlers = boot();
		const ctx = {
			cwd: "/proj",
			agent: { kind: "main" as const, name: "main" },
			model: { id: "grok-4.7", provider: "xai" },
			sessionManager: { getSessionId: () => session, getSessionFile: () => undefined },
		};
		const readStatus = () => JSON.parse(readFileSync(join(ledgerDir(), `${session}.json`), "utf8"));
		const events = () =>
			readFileSync(join(ledgerDir(), `${session}.jsonl`), "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { k?: string; purpose?: string });
		body(handlers, ctx, readStatus, events);
	} finally {
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		rmSync(root, { recursive: true, force: true });
	}
}

const finishedBash = { timeoutSeconds: 300, wallTimeMs: 40 };

describe("review findings 1-7", () => {
	test("finding 1: echo and quoted arguments are not executed checks", () => {
		expect(isCheckCommand("echo pytest")).toBe(false);
		expect(isCheckCommand('echo "pytest"')).toBe(false);
		expect(isCheckCommand("echo 'bun test'")).toBe(false);
		expect(isCheckCommand("printf '%s\\n' pytest")).toBe(false);
		expect(isCheckCommand("python3 -m pytest -q")).toBe(true);
		expect(isCheckCommand("cd proj && bun test extensions/test-agent-ledger.ts")).toBe(true);
	});

	test("finding 2: a pass needs a finished check, not a swallowed exit or a background start", () => {
		expect(checkResult("pytest >/dev/null 2>&1 || true", "", false, { ...finishedBash, trace: { status: 0 } }).result).toBe("unknown");
		expect(checkResult("pytest", "Backgrounded as job bg_1; its output is injected into the conversation as a follow-up the moment it finishes.", false, { trace: { status: 0 }, timeoutSeconds: 300 }).result).toBe("unknown");
		expect(checkResult("pytest", "Backgrounded as job bg_1", false, { async: { state: "running", jobId: "bg_1", type: "bash" }, timeoutSeconds: 300 }).result).toBe("unknown");
		expect(checkResult("pytest", "10 pass\n", false).result).toBe("unknown");
		expect(checkResult("bun test", "10 pass\n", false, finishedBash).result).toBe("pass");
		expect(checkResult("pytest", "10 pass\n", false, { ...finishedBash, async: { state: "completed", jobId: "bg_1", type: "bash" } }).result).toBe("pass");
		withLedger("finding-2", (handlers, ctx, readStatus) => {
			handlers.get("before_agent_start")?.({ prompt: "prove" }, ctx);
			handlers.get("tool_result")?.({
				toolName: "bash",
				input: { command: "bun test" },
				content: [{ type: "text", text: "10 pass\n" }],
				isError: false,
				details: { ...finishedBash, cwd: "/proj" },
			}, ctx);
			handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "done" }] }, ctx);
			expect(readStatus().verdict).toBe("VERIFIED");
			expect(readStatus().checks.at(-1)?.exit).toBe(0);
		});
	});

	test("finding 3: isError and a nonzero footer beat an earlier stdout exit 0", () => {
		expect(checkResult("bun test", "exit code: 0\n\nCommand exited with code 1", true, { trace: { status: 0 } }).result).toBe("fail");
		expect(checkResult("bun test", "exit code: 0\n\nCommand exited with code 1", false, finishedBash).result).toBe("fail");
	});

	test("finding 4: a pass in another tool cwd does not clear a failure", () => {
		withLedger("finding-4", (handlers, ctx, readStatus) => {
			handlers.get("before_agent_start")?.({ prompt: "prove" }, ctx);
			handlers.get("tool_result")?.({
				toolName: "bash",
				input: { command: "bun test" },
				content: [{ type: "text", text: "1 fail\n\nCommand exited with code 1" }],
				isError: true,
				details: { exitCode: 1, cwd: "/proj" },
			}, ctx);
			handlers.get("tool_result")?.({
				toolName: "bash",
				input: { command: "bun test", cwd: "/other" },
				content: [{ type: "text", text: "10 pass\n" }],
				isError: false,
				details: { trace: { status: 0 } },
			}, ctx);
			handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "done" }] }, ctx);
			const status = readStatus();
			expect(status.verdict).toBe("FAILED");
			expect(status.checks.some((check) => check.cwd === "/other" && check.result === "pass")).toBe(true);
		});
	});

	test("finding 5: a shell or eval write after a check, even at the same time, is not proof", () => {
		const sameTime = run({ checks: [{ t: 5, cmd: "bun test", cwd: "/proj", exit: 0, result: "pass" }], lastSideEffect: 5 });
		expect(verdictOf(sameTime, "done").verdict).not.toBe("VERIFIED");
		withLedger("finding-5", (handlers, ctx, readStatus) => {
			const pass = () =>
				handlers.get("tool_result")?.({
					toolName: "bash",
					input: { command: "bun test" },
					content: [{ type: "text", text: "10 pass\n" }],
					isError: false,
					details: { trace: { status: 0 }, cwd: "/proj" },
				}, ctx);
			const end = () => handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "done" }] }, ctx);
			handlers.get("before_agent_start")?.({ prompt: "prove" }, ctx);
			pass();
			handlers.get("tool_result")?.({
				toolName: "bash",
				input: { command: "sed -i 's/a/b/' source.ts" },
				content: [{ type: "text", text: "" }],
				isError: false,
				details: { trace: { status: 0 }, cwd: "/proj" },
			}, ctx);
			end();
			expect(readStatus().verdict).not.toBe("VERIFIED");
			handlers.get("before_agent_start")?.({ prompt: "prove again" }, ctx);
			pass();
			handlers.get("tool_result")?.({
				toolName: "eval",
				input: { code: "open('source.ts','w').write('changed')" },
				content: [{ type: "text", text: "" }],
				isError: false,
				details: {},
			}, ctx);
			end();
			expect(readStatus().verdict).not.toBe("VERIFIED");
		});
	});

	test("finding 6: api_key and bearer values are redacted before JSON is written", () => {
		const payload = {
			messages: [{ content: 'api_key="hunter2hunter2"\nAuthorization: Bearer hunter2hunter2' }],
			headers: { Authorization: "Bearer hunter2hunter2" },
			api_key: "hunter2hunter2",
		};
		expect(mask(JSON.stringify(payload))).toContain("hunter2hunter2");
		const saved = redactedPayload(payload);
		expect(saved).not.toContain("hunter2hunter2");
		expect(saved).toContain("«masked»");
	});

	test("finding 7: a request without purpose is recorded as unknown and not dropped", () => {
		withLedger("finding-7", (handlers, ctx, readStatus, events) => {
			handlers.get("before_provider_request")?.({
				payload: { tools: [], model: "fallback-model", messages: [{ role: "user", content: "genuine-request" }] },
			}, ctx);
			const requests = events().filter((event) => event.k === "request");
			expect(requests).toHaveLength(1);
			expect(requests[0]?.purpose).toBe("unknown");
			expect(readStatus().requests).toBe(1);
			expect(readFileSync(join(ledgerDir(), "finding-7.last-request.json"), "utf8")).toContain("genuine-request");
		});
	});
});
