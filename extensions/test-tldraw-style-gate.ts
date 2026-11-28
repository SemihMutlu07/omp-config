import { describe, expect, test } from "bun:test";
import { bashTldrOverwrite, decideWhenToCheck, shouldReportStyleFailure, tldrWritePath } from "./tldraw-style-gate.js";

describe("decide when to check", () => {
	test("a live board edit is snapshotted only for the main agent", () => {
		const command = "node tq.mjs POST /api/doc/board/exec";
		expect(decideWhenToCheck("bash", { command }, "main")).toEqual({ kind: "snapshot" });
		expect(decideWhenToCheck("bash", { command }, "sub")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("bash", { command }, undefined)).toEqual({ kind: "skip" });
	});

	test("the style check itself and unrelated bash are not checks", () => {
		expect(decideWhenToCheck("bash", { command: "node style-check.mjs --since /tmp/a.json" }, "main")).toEqual({
			kind: "skip",
		});
		expect(decideWhenToCheck("bash", { command: "ls /tmp && git status" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("grep", { path: "board.tldr", pattern: "draw" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("read", { path: "/tmp/board.tldr" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("edit", { path: "/tmp/board.tldr" }, "main")).toEqual({ kind: "skip" });
	});

	test("docs create and a quoted tq post are live edits", () => {
		expect(decideWhenToCheck("bash", { command: "curl -s localhost:5832/api/docs/create" }, "main").kind).toBe("snapshot");
		expect(decideWhenToCheck("bash", { command: "node tq.mjs' POST '/api/doc/x" }, "main").kind).toBe("snapshot");
	});

	test("a tldraw MCP write is a pre-check, another server is not", () => {
		expect(decideWhenToCheck("mcp__tldraw__create_shapes", { shapes: [] }, "main")).toEqual({
			kind: "mcp",
			tool: "create_shapes",
			args: { shapes: [] },
		});
		expect(decideWhenToCheck("mcp", { server: "notion", tool: "search", args: {} }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("tldraw_update_shapes", { id: "a" }, "sub")).toEqual({ kind: "skip" });
	});

	test("a whole .tldr write uses file mode; a zip and a read do not", () => {
		expect(decideWhenToCheck("write", { path: "/tmp/board.tldr" }, "main")).toEqual({
			kind: "file",
			path: "/tmp/board.tldr",
		});
		expect(decideWhenToCheck("write", { path: "[/tmp/board.tldr#A1B2]" }, "main")).toEqual({
			kind: "file",
			path: "/tmp/board.tldr",
		});
		expect(decideWhenToCheck("write", { path: "/tmp/main.tldraw" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("write", { path: "notes.md" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("bash", { command: "cat > /tmp/board.tldr <<'EOF'" }, "main")).toEqual({
			kind: "file",
			path: "/tmp/board.tldr",
		});
		expect(decideWhenToCheck("bash", { command: "echo nope 2> /tmp/board.tldr" }, "main")).toEqual({ kind: "skip" });
		expect(decideWhenToCheck("bash", { command: "cat >> /tmp/board.tldr" }, "main")).toEqual({ kind: "skip" });
		expect(bashTldrOverwrite("tee '/tmp/board.tldr'")).toBe("/tmp/board.tldr");
		expect(tldrWritePath("main.tldraw")).toBeNull();
	});

	test("a live edit wins over a .tldr redirect in the same command", () => {
		const command = "node tq.mjs POST /api/doc/x/exec && cat > /tmp/board.tldr";
		expect(decideWhenToCheck("bash", { command }, "main")).toEqual({ kind: "snapshot" });
	});
});

describe("when a check result is told to the agent", () => {
	test("only exit 1 is a style failure", () => {
		expect(shouldReportStyleFailure(1)).toBe(true);
		expect(shouldReportStyleFailure(0)).toBe(false);
		expect(shouldReportStyleFailure(2)).toBe(false);
	});
});
