import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export type ContractNotice = {
	message: string;
	level: "info" | "warning";
};

export type ContractInput = {
	ompPath: string;
	homeAgentsPath: string;
	modelId: string;
	homeDir: string;
};

type Digest = {
	hash: string;
	bytes: number;
	mtimeMs: number;
	resolved: string;
};

function formatMtime(ms: number): string {
	const date = new Date(ms);
	const y = String(date.getFullYear());
	const mo = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	const h = String(date.getHours()).padStart(2, "0");
	const mi = String(date.getMinutes()).padStart(2, "0");
	return `${y}-${mo}-${d} ${h}:${mi}`;
}

function tilde(resolved: string, homeDir: string): string {
	const home = homeDir.endsWith("/") ? homeDir.slice(0, -1) : homeDir;
	if (resolved === home) return "~";
	if (resolved.startsWith(`${home}/`)) return `~${resolved.slice(home.length)}`;
	return resolved;
}

function digest(path: string): Digest | null {
	try {
		const resolved = realpathSync(path);
		const buf = readFileSync(resolved);
		const stat = statSync(resolved);
		return {
			hash: createHash("sha256").update(buf).digest("hex"),
			bytes: buf.length,
			mtimeMs: stat.mtimeMs,
			resolved,
		};
	} catch {
		return null;
	}
}

/** Hash the resolved omp contract and compare it with ~/AGENTS.md. Never throws. */
export function describeContract(input: ContractInput): ContractNotice {
	try {
		const omp = digest(input.ompPath);
		if (!omp) return { message: "contract: MISSING", level: "warning" };
		let mismatch = false;
		const home = digest(input.homeAgentsPath);
		if (home && home.resolved !== omp.resolved && home.hash !== omp.hash) mismatch = true;
		const modelId = input.modelId.trim() || "?";
		const message =
			`contract: ${tilde(omp.resolved, input.homeDir)} sha256:${omp.hash.slice(0, 8)} ${omp.bytes}B mtime ${formatMtime(omp.mtimeMs)} | model ${modelId}` +
			(mismatch ? " | MISMATCH" : "");
		return { message, level: mismatch ? "warning" : "info" };
	} catch {
		return { message: "contract: MISSING", level: "warning" };
	}
}

export default function (pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		try {
			if (ctx.agent?.kind !== "main" || !ctx.hasUI) return;
			const home = homedir();
			const model = ctx.model;
			const modelId = model && typeof model.id === "string" ? model.id : "?";
			const notice = describeContract({
				ompPath: join(home, ".omp/agent/AGENTS.md"),
				homeAgentsPath: join(home, "AGENTS.md"),
				modelId,
				homeDir: home,
			});
			ctx.ui.notify(notice.message, notice.level);
		} catch {
			// A canary must not break session start.
		}
	});
}
