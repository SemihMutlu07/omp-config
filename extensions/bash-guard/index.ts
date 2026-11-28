import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate as truncateToWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	analyzeBashCommand,
	firstPatternReason,
	HEADLESS_BLOCKED,
	MAIN_DISABLED_BLOCKED,
	nonInteractiveDecision,
	type Risk,
} from "./classify.ts";

/** Raw terminal input (legacy and kitty encodings), same set prompt-snippets accepts. */
const KEY_SEQUENCES: Record<string, string[]> = {
	escape: ["\x1b", "\x1b[27u"],
	return: ["\r", "\n", "\x1b[13u"],
	up: ["\x1b[A", "\x1bOA", "\x1b[1;1A"],
	down: ["\x1b[B", "\x1bOB", "\x1b[1;1B"],
	// ctrl+c: legacy ETX, kitty CSI-u (codepoint 99, modifier 5), xterm modifyOtherKeys.
	"ctrl+c": ["\x03", "\x1b[99;5u", "\x1b[99;5:1u", "\x1b[27;5;99~"],
};

function matchesKey(data: string, key: string): boolean {
	if (KEY_SEQUENCES[key]?.includes(data)) return true;
	// Kitty CSI-u with lock bits or a repeat event still aborts.
	if (key !== "ctrl+c") return false;
	const kitty = /^\x1b\[99(?:;(\d+))?(?::(\d+))?u$/.exec(data);
	if (!kitty) return false;
	const modifier = (kitty[1] ? Number(kitty[1]) : 1) - 1;
	const eventType = kitty[2] ? Number(kitty[2]) : 1;
	return eventType !== 3 && (modifier & 4) !== 0;
}

function bashCommand(event: { toolName?: string; input?: { command?: unknown } | null }): string | undefined {
	if (event.toolName !== "bash") return undefined;
	const command = event.input?.command;
	return typeof command === "string" ? command : undefined;
}

type OverlayTheme = {
	fg(color: string, text: string): string;
	bold(text: string): string;
};

async function promptRunOrAbort(ctx: ExtensionContext, command: string, risk: Risk): Promise<"run" | "abort"> {
	if (!ctx.hasUI || ctx.mode === "print" || ctx.mode === "json") return "abort";

	const choice = await ctx.ui.custom<"run" | "abort">(
		(ui, theme: OverlayTheme, _kb, done) => {
			const items = [
				{ value: "run" as const, label: "Run", description: "Execute the command" },
				{ value: "abort" as const, label: "Abort", description: "Block this command" },
			];
			// Fail closed: Abort stays selected until the user moves to Run.
			let selected = 1;
			let settled = false;
			const finish = (value: "run" | "abort") => {
				if (settled) return;
				settled = true;
				done(value);
			};

			return {
				render(width: number): string[] {
					const fit = (text: string) => truncateToWidth(text, Math.max(0, width));
					const rule = fit(theme.fg("warning", "─".repeat(Math.max(1, width))));
					const lines = [
						rule,
						fit(theme.fg("warning", theme.bold("Potentially destructive bash command"))),
						fit(`Command flagged as ${risk.severity.toUpperCase()} risk:`),
						"",
					];
					for (const reason of risk.reasons) lines.push(fit(`• ${reason}`));
					lines.push("", fit("Command:"));
					for (const row of command.replaceAll("\t", "    ").split("\n")) lines.push(fit(row));
					lines.push("");
					for (const [i, item] of items.entries()) {
						const here = i === selected;
						const pointer = here ? theme.fg("accent", "› ") : "  ";
						const label = here ? theme.fg("accent", theme.bold(item.label)) : item.label;
						const hint = theme.fg("dim", `  ${item.description}`);
						lines.push(fit(`${pointer}${label}${hint}`));
					}
					lines.push(rule, fit(theme.fg("dim", "↑↓ select · Enter confirm · Esc/Ctrl+C abort")));
					return lines;
				},
				handleInput(data: string): void {
					if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
						finish("abort");
						return;
					}
					if (matchesKey(data, "up")) {
						selected = (selected - 1 + items.length) % items.length;
						ui.requestRender();
						return;
					}
					if (matchesKey(data, "down")) {
						selected = (selected + 1) % items.length;
						ui.requestRender();
						return;
					}
					if (matchesKey(data, "return")) finish(items[selected]?.value === "run" ? "run" : "abort");
				},
			};
		},
		{ overlay: true },
	);

	return choice ?? "abort";
}

// PI_SUBAGENT_DEPTH is 0 (or unset) in the main session and >= 1 in spawned subagent processes.
// Behaviour branches on this: interactive prompting in the main session, headless hard-block
// for catastrophic operations in subagents (where stdin is /dev/null and no UI is available).
const _subagentDepth = Number(process.env.PI_SUBAGENT_DEPTH ?? "0");
const _isSubagent = Number.isFinite(_subagentDepth) && _subagentDepth >= 1;

// Warning shown via ctx.ui.setStatus when bash-guard is disabled. Pi joins all
// extension statuses on a single line sorted alphabetically by key, so:
//
// - Key has a leading space so it sorts before any letter-keyed extension,
//   guaranteeing the warning stays visible (truncateToWidth chops the right).
// - We deliberately do NOT pad the text to full width — that would push other
//   extensions' statuses off-screen via truncation.
// - Background is truecolor pure red (#FF0000) instead of the basic palette
//   color 41 (which terminals remap per theme, often appearing brown/orange).
//   Foreground is truecolor white for high contrast on pure red.
// - NBSPs (U+00A0) handle intra-warning spacing because the footer's
//   sanitizeStatusText collapses runs of ASCII spaces via / +/g.
const BASH_GUARD_STATUS_KEY = " bash-guard";

const SUBAGENT_BLOCK_SUFFIX =
	"This is a non-interactive subagent session — catastrophic operations are not permitted. " +
	"Propose a safer alternative or ask the parent agent to confirm with the user.";

const DISABLED_FLOOR_SUFFIX =
	"Even with bash-guard disabled, this pattern is considered too destructive to run unattended. " +
	"Re-enable bash-guard with /bash-guard and confirm interactively, or propose a safer alternative.";

function failClosedReason(reason: string): string {
	return (
		`Blocked by bash-guard (non-interactive, fail-closed): ${reason}. ` +
		"No UI is available to confirm this command, so it is blocked. " +
		"Run it in an interactive session and confirm, or propose a safer alternative."
	);
}

function needsFailClosed(ctx: { hasUI?: boolean; mode?: string }): boolean {
	if (!ctx.hasUI) return true;
	const mode = ctx.mode;
	if (mode === "tui" || mode === "rpc") return false;
	return mode !== undefined;
}

function offBadge(theme: { bg: (color: string, text: string) => string; bold: (text: string) => string; fg: (color: string, text: string) => string }): string {
	return theme.bg("toolErrorBg", theme.bold(theme.fg("error", " ⚠ BG OFF ")));
}

export default function (pi: ExtensionAPI) {
	if (_isSubagent) {
		// Subagent mode: hard-block catastrophic operations, no prompting.
		pi.on("tool_call", async (event) => {
			const command = bashCommand(event);
			if (command === undefined) return;
			const reason = firstPatternReason(command, HEADLESS_BLOCKED);
			if (!reason) return;
			return {
				block: true,
				reason: `Blocked by bash-guard: ${reason}. ${SUBAGENT_BLOCK_SUFFIX}`,
			};
		});
		return;
	}

	// Main session mode: interactive prompting.
	pi.registerFlag("bash-guard-auto-allow", {
		description: "If set, bash-guard will not block when no UI is available (non-interactive modes).",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("bash-guard-disabled", {
		description: "Start the session with bash-guard disabled (autonomous mode; hard-block floor still applies).",
		type: "boolean",
		default: false,
	});

	// Session-local toggle. Default OFF (yolo / auto-allow). The hard-block floor
	// still applies. /bash-guard flips it back on for this session.
	// Intentionally not persisted across reloads or restarts.
	let disabled = true;

	pi.on("session_start", async (event, ctx) => {
		if (event.reason === "startup" && pi.getFlag("--bash-guard-disabled") === true) {
			disabled = true;
		}
		if (event.reason === "startup" && disabled && ctx.hasUI) {
			ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, offBadge(ctx.ui.theme));
		}
	});

	pi.registerCommand("bash-guard", {
		description: "Toggle bash-guard. Default is disabled (autonomous); toggle re-enables interactive prompts for this session.",
		handler: async (_args, ctx) => {
			disabled = !disabled;
			if (disabled) {
				ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, offBadge(ctx.ui.theme));
				ctx.ui.notify(
					"bash-guard DISABLED for this session. Catastrophic operations are still hard-blocked. Run /bash-guard again to re-enable.",
					"warning",
				);
			} else {
				ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, undefined);
				ctx.ui.notify("bash-guard re-enabled.", "info");
			}
		},
	});

	// Avoid annoying retry loops: if the exact command was aborted recently, auto-block it.
	const recentlyAborted = new Map<string, number>();
	const ABORT_REMEMBER_MS = 60_000;

	pi.on("tool_call", async (event, ctx) => {
		const command = bashCommand(event);
		if (command === undefined) return;

		// In-process omp subagents share this module, so PI_SUBAGENT_DEPTH at load
		// time stays 0. Treat them like headless subagents: no prompt, catastrophic floor.
		const agent = ctx.agent;
		const inProcessSubagent =
			_isSubagent || agent?.kind === "sub" || (typeof agent?.depth === "number" && agent.depth >= 1);
		if (inProcessSubagent) {
			const reason = firstPatternReason(command, HEADLESS_BLOCKED);
			if (!reason) return;
			return {
				block: true,
				reason: `Blocked by bash-guard: ${reason}. ${SUBAGENT_BLOCK_SUFFIX}`,
			};
		}

		// omp -p / no UI: never prompt and never silently allow a flagged command.
		// --bash-guard-auto-allow is the explicit opt-out and falls through to the old path.
		if (needsFailClosed(ctx) && pi.getFlag("--bash-guard-auto-allow") !== true) {
			const decision = nonInteractiveDecision(command);
			if (decision.action === "block") {
				return { block: true, reason: failClosedReason(decision.reason) };
			}
			return;
		}

		// Disabled (autonomous) mode: skip interactive prompting entirely, but keep
		// a hard-block floor for catastrophic operations.
		if (disabled) {
			const reason = firstPatternReason(command, MAIN_DISABLED_BLOCKED);
			if (!reason) return;
			return {
				block: true,
				reason: `Blocked by bash-guard (disabled-mode floor): ${reason}. ${DISABLED_FLOOR_SUFFIX}`,
			};
		}

		const risk = analyzeBashCommand(command);
		if (!risk) return;

		const now = Date.now();
		const lastAbort = recentlyAborted.get(command);
		if (lastAbort && now - lastAbort < ABORT_REMEMBER_MS) {
			return {
				block: true,
				reason:
					"Blocked by bash-guard: command was already aborted recently. Ask the user for a safer alternative; do not retry the same command.",
			};
		}

		if (!ctx.hasUI && pi.getFlag("--bash-guard-auto-allow")) {
			return;
		}

		const choice = await promptRunOrAbort(ctx, command, risk);
		if (choice === "run") return;

		recentlyAborted.set(command, now);
		return {
			block: true,
			reason:
				"Blocked by user via bash-guard (potentially destructive command). Ask the user for confirmation or propose a non-destructive alternative.",
		};
	});
}
