import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { describeContract } from "./index.ts";

const BODY = "contract body\n";
const WHEN = new Date(2026, 10, 28, 20, 5, 0);

function hash8(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

function fixture(homeBody: string | null): { home: string; ompPath: string; homeAgentsPath: string } {
	const root = mkdtempSync(join(tmpdir(), "agents-canary-"));
	const home = join(root, "home");
	mkdirSync(join(home, ".agents"), { recursive: true });
	mkdirSync(join(home, ".omp/agent"), { recursive: true });
	const real = join(home, ".agents/AGENTS.md");
	writeFileSync(real, BODY);
	utimesSync(real, WHEN, WHEN);
	const ompPath = join(home, ".omp/agent/AGENTS.md");
	symlinkSync(real, ompPath);
	const homeAgentsPath = join(home, "AGENTS.md");
	if (homeBody === null) {
		// leave ~/AGENTS.md absent
	} else if (homeBody === BODY) {
		symlinkSync(real, homeAgentsPath);
	} else {
		writeFileSync(homeAgentsPath, homeBody);
	}
	return { home, ompPath, homeAgentsPath };
}

describe("describeContract", () => {
	test("formats the resolved contract", () => {
		const paths = fixture(BODY);
		try {
			const notice = describeContract({
				ompPath: paths.ompPath,
				homeAgentsPath: paths.homeAgentsPath,
				modelId: "grok-4.7",
				homeDir: paths.home,
			});
			expect(notice.level).toBe("info");
			expect(notice.message).toBe(
				`contract: ~/.agents/AGENTS.md sha256:${hash8(BODY)} ${Buffer.byteLength(BODY)}B mtime 2026-11-28 20:05 | model grok-4.7`,
			);
		} finally {
			rmSync(join(paths.home, ".."), { recursive: true, force: true });
		}
	});

	test("warns MISSING when the omp contract cannot be read", () => {
		const root = mkdtempSync(join(tmpdir(), "agents-canary-"));
		try {
			const notice = describeContract({
				ompPath: join(root, "missing.md"),
				homeAgentsPath: join(root, "also-missing.md"),
				modelId: "grok-4.7",
				homeDir: root,
			});
			expect(notice).toEqual({ message: "contract: MISSING", level: "warning" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("warns when ~/AGENTS.md hashes differ", () => {
		const paths = fixture("other contract\n");
		try {
			const notice = describeContract({
				ompPath: paths.ompPath,
				homeAgentsPath: paths.homeAgentsPath,
				modelId: "grok-4.7",
				homeDir: paths.home,
			});
			expect(notice.level).toBe("warning");
			expect(notice.message).toBe(
				`contract: ~/.agents/AGENTS.md sha256:${hash8(BODY)} ${Buffer.byteLength(BODY)}B mtime 2026-11-28 20:05 | model grok-4.7 | MISMATCH`,
			);
		} finally {
			rmSync(join(paths.home, ".."), { recursive: true, force: true });
		}
	});
});
