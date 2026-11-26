import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

function loadTaste(): Promise<string> {
	return new Promise((resolve) => {
		const script = join(homedir(), ".agents/scripts/taste-brief.py");
		const child = execFile("python3", ["-B", script, "--format", "text"], {
			timeout: 5_000,
			maxBuffer: 16_384,
		}, (error, stdout) => {
			const content = stdout.trim();
			resolve(!error && Buffer.byteLength(content, "utf8") <= 4096 ? content : "");
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end();
	});
}

export default function (pi: ExtensionAPI) {
	let pending: Promise<string> | undefined;
	pi.on("session_start", () => { pending = undefined; });
	pi.on("context", async (event) => {
		const first = event.messages.findIndex((message) => message.role === "user");
		if (first < 0) return;
		const content = await (pending ??= loadTaste());
		if (!content) return;
		// Keep this out of session history and out of Kasa's user-query selection.
		return { messages: [
			...event.messages.slice(0, first),
			{ role: "user" as const, attribution: "agent" as const, content, timestamp: 0 },
			...event.messages.slice(first),
		] };
	});
}
