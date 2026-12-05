import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/**
 * Silent turn record for the Kasa handoff.
 *
 * The user-facing reply has no required format. This extension derives the record
 * itself and writes it into the top of today's handoff file, which Kasa context
 * already injects at the next session start. Nothing is shown to the user and no
 * hidden repair turn is requested.
 *
 * Record fields, in the old line format so vault scripts keep reading it:
 * - `Yaptım`: the first sentence of the last assistant reply (the result comes first).
 * - `Kanıt`: real files written in this run (not `proc://`, `agent://`, `local://` addresses),
 *   or the count of commits/board edits; a command count is not proof, so it reads `kanıt yok`.
 * - `Sırada`: the last sentence when it asks the user for something, otherwise `yok`. Then Jev
 *   picks the reply sentence that names the next action and the line is rewritten in place
 *   (judgment from Jev, decision in `pickNext`). A failed or unsure Jev call keeps the first line.
 * A reply that still carries labeled `Yaptım:` / `Kanıt:` / `Sırada:` lines wins, so
 * older habits keep their exact text. A chat run without tools writes nothing.
 */
const BEGIN = "<!-- kasa-handoff:auto:begin -->";
const END = "<!-- kasa-handoff:auto:end -->";
const ENTRY_CLIP = 240;
const INTENT_CLIP = 160;
const INTENT_KEEP = 2;
const BLOCK_BUDGET = 1000;
// Per-line byte caps: newest closing + one intent always fit the budget, even in 2-byte Turkish text.
const ENTRY_BYTES = 450;
const NEXT_BYTES = 200;
const INTENT_BYTES = 360;
const FILE_KEEP = 4;
// A closing sentence that asks the user for something. Anything else means nothing is pending.
const ASKS_USER = /(\?\s*$|\bsen(den|in|i)?\b|\bsana\b|semih|onay|karar|istersen|cihaz|telefon|iphone|giri[şs] yap|şifre|token)/i;
const NOTHING_PENDING = /(gerekmiyor|gerek yok|bekleyen (bir )?(şey|iş) yok|senden bir şey yok)/i;
/** Commands that change state even without a write-like tool: commits, layout and board edits. */
const MUTATING_COMMAND = /(^|[\s;&|])(git\s+(commit|push|merge|rebase|cherry-pick)|gh\s+pr|tern\s+(move|close|rename|split|pip|dock)|tuval\s+(card|resolve|close|open|new|branch|link))/;
const WRITE_TOOL = /(edit|write|patch|replace|create|move|rename|delete)/i;

export type ClosingBlock = { done: string; proof: string; next: string };
export type RunActivity = { files: string[]; commands: number; tools: number; changes?: number };

const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const JEV_YES = 0.7;
const JEV_NO = 0.3;
/** Internal addresses (`proc://…`, `agent://…`, `local://…`) cannot be opened by the next session. */
const PSEUDO_PATH = /^[a-z][\w+.-]*:\/\//i;

export function realFiles(files: string[]): string[] {
	return files.filter((file) => !PSEUDO_PATH.test(file));
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const value = part as { type?: unknown; text?: unknown };
		if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
	}
	return parts.join("\n");
}

/** Assistant text only; tool results and user rows are ignored. */
export function assistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const row = message as { role?: unknown; content?: unknown };
	return row.role === "assistant" ? textOf(row.content) : "";
}

/**
 * Reads the closing block from the last assistant text. Labels must start a line;
 * a leading bullet or bold marker is tolerated. The last complete block wins.
 */
export function parseClosingBlock(text: string): ClosingBlock | null {
	const labels: Array<[string, keyof ClosingBlock]> = [
		["Yaptım:", "done"],
		["Kanıt:", "proof"],
		["Sırada:", "next"],
	];
	const found: Partial<ClosingBlock> = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim().replace(/^[-*]\s+/, "").replace(/\*\*/g, "");
		for (const [label, key] of labels) {
			if (line.startsWith(label)) {
				found[key] = line.slice(label.length).replace(/\s+/g, " ").trim().slice(0, ENTRY_CLIP);
			}
		}
	}
	if (!found.done || !found.proof || !found.next) return null;
	return { done: found.done, proof: found.proof, next: found.next };
}

function plain(line: string): string {
	return line
		.replace(/^\s*(#+|[-*>]|\d+[.)])\s+/, "")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Sentences of a reply, markdown stripped, in order. Code fences are skipped. */
function sentences(text: string): string[] {
	const out: string[] = [];
	let fenced = false;
	for (const raw of text.split(/\r?\n/)) {
		if (/^\s*```/.test(raw)) {
			fenced = !fenced;
			continue;
		}
		if (fenced) continue;
		const line = plain(raw);
		if (!line) continue;
		for (const part of line.split(/(?<=[.!?…])\s+/)) {
			const clean = part.trim();
			if (clean) out.push(clean);
		}
	}
	return out;
}

function clip(text: string): string {
	return text.length > ENTRY_CLIP ? `${text.slice(0, ENTRY_CLIP - 1)}…` : text;
}

/** Proof the next session can open: real files, else commits/board edits, else `kanıt yok`. */
export function describeActivity(activity: RunActivity): string {
	const files = realFiles(activity.files);
	if (files.length > 0) {
		const shown = files.slice(-FILE_KEEP);
		const more = files.length - shown.length;
		return clip(`dosya: ${shown.join(", ")}${more > 0 ? ` (+${more})` : ""}`);
	}
	if (activity.changes) return `\`commit/pano değişikliği: ${activity.changes}\``;
	return "kanıt yok";
}

/**
 * The record for a turn. Labeled lines win when present; otherwise the record is derived
 * from the reply and the run's activity. Returns null when the reply has no text.
 */
export function deriveRecord(text: string, activity: RunActivity): ClosingBlock | null {
	const labeled = parseClosingBlock(text);
	if (labeled) return labeled;
	const list = sentences(text);
	if (list.length === 0) return null;
	const last = list.length > 1 ? list[list.length - 1] : "";
	return {
		done: clip(list[0]),
		proof: describeActivity(activity),
		next: last && ASKS_USER.test(last) && !NOTHING_PENDING.test(last) ? clip(last) : "yok",
	};
}

/** The reply's closing sentences, keyed by a short word slug so Jev sees a meaningful option name. */
export function nextCandidates(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const sentence of sentences(text).slice(-12)) {
		if (sentence.length < 12 || sentence.startsWith("|")) continue;
		let slug =
			sentence
				.toLowerCase()
				.normalize("NFKD")
				.replace(/[^a-z0-9\s]/g, "")
				.trim()
				.split(/\s+/)
				.slice(0, 6)
				.join("_") || "cumle";
		while (slug in out) slug += "_";
		out[slug] = sentence;
	}
	return out;
}

export type JevNext = { namesNextAction: number; choice: string };

/** Truth table: a clear yes takes Jev's sentence, a clear no is `yok`, an unsure band keeps the first line. */
export function pickNext(answer: JevNext, candidates: Record<string, string>, fallback: string): string {
	if (answer.namesNextAction > JEV_YES && candidates[answer.choice]) return clip(candidates[answer.choice]);
	if (answer.namesNextAction < JEV_NO) return "yok";
	return fallback;
}

function jevKey(): string | null {
	if (process.env.KASA_HANDOFF_JEV === "off") return null;
	const env = process.env.TYPESAFE_API_KEY?.trim();
	if (env) return env;
	try {
		const auth = JSON.parse(readFileSync(join(homedir(), ".pi/agent/auth.json"), "utf8"));
		return typeof auth?.typesafe?.key === "string" ? auth.typesafe.key.trim() || null : null;
	} catch {
		return null;
	}
}

/**
 * Asks Jev which closing sentence names the next action. Returns null when there is no key or
 * no candidate; a failed call throws, so the caller keeps the first line instead of reading a "no".
 */
export async function refineNext(
	text: string,
	fallback: string,
	opts: { key?: string | null; fetcher?: typeof fetch } = {},
): Promise<string | null> {
	const key = opts.key === undefined ? jevKey() : opts.key;
	if (!key) return null;
	const candidates = nextCandidates(text);
	if (Object.keys(candidates).length === 0) return null;
	const body = {
		model: "jev-latest",
		state: { reply: sentences(text).join(" ").slice(-4000) },
		questions: {
			names_next_action: {
				type: "noul",
				instructions: "`reply` names a concrete action for the next work session.",
				criteria: {
					true: "A specific action is named, such as 'merge PR #166' or 'make the close step refuse a handoff line without a next step'",
					false: "The reply only reports what was done, or ends with a vague offer such as 'shall I do this?' that does not say what 'this' is",
				},
			},
			next_action: {
				type: "choice",
				instructions: "Which sentence of `reply` states the action the next work session should do?",
				criteria: candidates,
			},
		},
	};
	const res = await (opts.fetcher ?? fetch)(JEV_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) throw new Error(`jev HTTP ${res.status}`);
	const json: unknown = await res.json();
	const answers = json && typeof json === "object" && "answers" in json ? json.answers : null;
	const field = (id: string, kind: "noul" | "choice"): unknown => {
		const entry = answers && typeof answers === "object" && id in answers ? Reflect.get(answers, id) : null;
		return entry && typeof entry === "object" && kind in entry ? Reflect.get(entry, kind) : undefined;
	};
	const noul = field("names_next_action", "noul");
	const choice = field("next_action", "choice");
	if (typeof noul !== "number" || typeof choice !== "string") throw new Error("jev: unexpected answer shape");
	return pickNext({ namesNextAction: noul, choice }, candidates, fallback);
}

function clock(now: Date): string {
	return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/** Cuts a line to a UTF-8 byte cap on a character boundary, so Turkish text cannot blow the budget. */
export function clampBytes(line: string, max: number): string {
	if (Buffer.byteLength(line, "utf8") <= max) return line;
	let out = "";
	for (const char of line) {
		if (Buffer.byteLength(out + char, "utf8") > max - 3) break;
		out += char;
	}
	return `${out}…`;
}

/**
 * Over budget, Yaptım and Kanıt shrink first: the next session acts on Sırada.
 * Sırada keeps up to NEXT_BYTES; Kanıt keeps at least half of what is left.
 */
export function projectTag(cwd: string): string {
	const home = homedir();
	const dev = join(home, "dev");
	let base = "";
	if (cwd === dev || cwd.startsWith(`${dev}/`)) {
		base = cwd.slice(dev.length + 1).split("/")[0] || "dev";
	} else if (cwd === home || cwd.startsWith(`${home}/`)) {
		base = cwd.slice(home.length + 1).split("/")[0] || "home";
	} else {
		base = cwd.split("/").filter(Boolean).pop() || "cwd";
	}
	return base.replace(/[^\w.-]/g, "").slice(0, 40) || "cwd";
}

function agentHead(now: Date, agent: string, project?: string): string {
	const proj = project ? ` [${project}]` : "";
	return `- ${clock(now)} [${agent}]${proj}`;
}

/**
 * Over budget, Yaptım and Kanıt shrink first: the next session acts on Sırada.
 * Sırada keeps up to NEXT_BYTES; Kanıt keeps at least half of what is left.
 * Optional project keeps `[agent]` so vault scripts still see the old token.
 */
export function formatEntry(block: ClosingBlock, now: Date, agent: string, project?: string): string {
	const head = `${agentHead(now, agent, project)} Yaptım: `;
	const next = clampBytes(block.next, NEXT_BYTES);
	const room = ENTRY_BYTES - Buffer.byteLength(`${head} | Kanıt:  | Sırada: ${next}`, "utf8");
	const proof = clampBytes(block.proof, Math.max(room - Buffer.byteLength(block.done, "utf8"), Math.floor(room / 2)));
	const done = clampBytes(block.done, room - Buffer.byteLength(proof, "utf8"));
	return clampBytes(`${head}${done} | Kanıt: ${proof} | Sırada: ${next}`, ENTRY_BYTES);
}

/** The user's first prompt of a session, one line, clipped. */
export function formatIntent(text: string, now: Date, agent: string, project?: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const clipped = flat.length > INTENT_CLIP ? `${flat.slice(0, INTENT_CLIP)}…` : flat;
	return clampBytes(`${agentHead(now, agent, project)} Niyet: "${clipped}"`, INTENT_BYTES);
}


/** Newest first. The newest line never drops; old closings drop before intents. */
function fit(lines: string[]): string[] {
	const isIntent = (line: string) => line.includes(" Niyet: ");
	let intents = 0;
	const kept = lines.filter((line) => !isIntent(line) || ++intents <= INTENT_KEEP);
	const size = () => Buffer.byteLength(kept.join("\n"), "utf8");
	while (kept.length > 1 && size() > BLOCK_BUDGET) {
		let drop = kept.length - 1;
		for (let i = kept.length - 1; i > 0; i--) {
			if (!isIntent(kept[i])) {
				drop = i;
				break;
			}
		}
		kept.splice(drop, 1);
	}
	return kept;
}

/**
 * Puts the entry at the top of the marked block and keeps the earlier lines within a
 * byte budget. The block lives after the frontmatter so the fixed-size Kasa session-start
 * excerpt can see it. An entry equal to the newest line is left alone.
 */
export function applyEntry(fileText: string, entry: string): string {
	const blockRe = /<!-- kasa-handoff:auto:begin -->[\s\S]*?<!-- kasa-handoff:auto:end -->/;
	const existing = blockRe.exec(fileText);
	const earlier = existing
		? existing[0].split("\n").filter((line) => line.startsWith("- "))
		: [];
	if (earlier[0] === entry) return fileText;
	const fresh = `${BEGIN}\n${fit([entry, ...earlier]).join("\n")}\n${END}`;
	if (existing) return fileText.replace(blockRe, () => fresh);
	const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(fileText);
	if (frontmatter) {
		return `${fileText.slice(0, frontmatter[0].length)}\n${fresh}\n\n${fileText.slice(frontmatter[0].length).replace(/^\n+/, "")}`;
	}
	return fileText.length === 0 ? `${fresh}\n` : `${fresh}\n\n${fileText}`;
}

function seed(now: Date): string {
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	const date = `${now.getFullYear()}-${month}-${day}`;
	return `---\ntitle: Devir — ${date}\ndate: ${date}\nstatus: handoff\nepistemic: measured\ntags: [handoff, omp]\n---\n`;
}

function closingPath(root: string, now: Date): string {
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return join(root, "handoff", `${now.getFullYear()}-${month}-${day}.md`);
}

/**
 * Writes one line into today's handoff. Returns false when the vault or its
 * handoff directory is absent, so a stray session never creates a fake vault.
 */
export function writeLine(root: string, line: string, now: Date): boolean {
	const handoffDir = join(root, "handoff");
	if (!existsSync(handoffDir)) return false;
	const release = acquireLock(join(handoffDir, ".kasa-handoff.lock"));
	try {
		const path = closingPath(root, now);
		const before = existsSync(path) ? readFileSync(path, "utf8") : seed(now);
		const after = applyEntry(before, line);
		if (after === before) return false;
		const temp = `${path}.kasa-handoff-${process.pid}.tmp`;
		writeFileSync(temp, after);
		renameSync(temp, path);
		return true;
	} finally {
		release();
	}
}

/** Swaps one exact line in today's handoff (the Jev pass). False when the line is gone or the vault is absent. */
export function replaceLine(root: string, oldLine: string, newLine: string, now: Date): boolean {
	const handoffDir = join(root, "handoff");
	const path = closingPath(root, now);
	if (oldLine === newLine || !existsSync(path)) return false;
	const release = acquireLock(join(handoffDir, ".kasa-handoff.lock"));
	try {
		const before = readFileSync(path, "utf8");
		if (!before.includes(oldLine)) return false;
		const temp = `${path}.kasa-handoff-${process.pid}.tmp`;
		writeFileSync(temp, before.replace(oldLine, () => newLine));
		renameSync(temp, path);
		return true;
	} finally {
		release();
	}
}

/**
 * Cross-process lock shared with scripts/claude-kasa-handoff.py. mkdir is atomic
 * on every platform, so two sessions closing a turn together cannot both read the
 * same base file. A lock older than 10 s is stale and gets broken.
 */
function acquireLock(lockDir: string): () => void {
	const deadline = Date.now() + 3000;
	for (;;) {
		try {
			mkdirSync(lockDir);
			return () => rmSync(lockDir, { recursive: true, force: true });
		} catch {
			if (Date.now() - statSync(lockDir, { throwIfNoEntry: false })?.mtimeMs! > 10_000) {
				rmSync(lockDir, { recursive: true, force: true });
			} else if (Date.now() > deadline) {
				return () => {};
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
}

export function writeEntry(root: string, block: ClosingBlock, now: Date, agent: string, project?: string): boolean {
	return writeLine(root, formatEntry(block, now, agent, project), now);
}

export default function (pi: ExtensionAPI) {
	let activity: RunActivity = { files: [], commands: 0, tools: 0, changes: 0 };
	let intentSaved = false;
	const resetRun = () => {
		activity = { files: [], commands: 0, tools: 0, changes: 0 };
	};

	pi.on("session_start", () => {
		intentSaved = false;
		resetRun();
	});

	// The first typed prompt of a session is the user's intent. It is saved once, so the
	// next session sees what was asked, not only how the last turn ended.
	pi.on("input", (event, ctx) => {
		if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
		if (event.source !== "interactive" && event.source !== "rpc") return;
		const text = typeof event.text === "string" ? event.text.trim() : "";
		if (!text || text.startsWith("/") || text.startsWith("!")) return;
		// A typed prompt starts a new run.
		resetRun();
		if (intentSaved) return;
		intentSaved = true;
		try {
			const root = process.env.KASA_ROOT ?? join(homedir(), "Kasa");
			const tmp = tmpdir();
			const scratch = (path: string) => path === tmp || path.startsWith(`${tmp}/`);
			if (scratch(ctx.cwd ?? "") && !scratch(root)) return;
			writeLine(root, formatIntent(text, new Date(), "omp", projectTag(ctx.cwd ?? "")), new Date());
		} catch (error) {
			pi.logger?.warn?.(`kasa-handoff: ${String(error)}`);
		}
	});

	// Observes only. Files come from a write-like tool's `path`; commands from `command`.
	pi.on("tool_call", (event, ctx) => {
		if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
		const call = (event ?? {}) as { toolName?: unknown; input?: Record<string, unknown> };
		const name = typeof call.toolName === "string" ? call.toolName : "";
		const input = call.input && typeof call.input === "object" ? call.input : {};
		activity.tools += 1;
		if (typeof input.command === "string") {
			activity.commands += 1;
			// A commit, push, layout move or board edit is a change even when no file was written.
			if (MUTATING_COMMAND.test(input.command)) activity.changes = (activity.changes ?? 0) + 1;
		}
		const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
		if (path && WRITE_TOOL.test(name) && !activity.files.includes(path)) activity.files.push(path);
	});

	pi.on("turn_end", (event, ctx) => {
		if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
		const results = Array.isArray(event?.toolResults) ? event.toolResults.length : 0;
		// tool_call may be absent in a host version; keep the run marked as a work run anyway.
		if (results > activity.tools) activity.tools = results;
	});

	// Never blocks, never continues: the reply stays as the agent wrote it.
	pi.on("session_stop", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !event.last_assistant_message) return;
		const text = assistantText(event.last_assistant_message);
		const labeled = parseClosingBlock(text);
		// A run that only read, grepped or answered changed nothing; logging it turns the
		// handoff into a diary of chat turns and buries the work.
		if (!labeled && realFiles(activity.files).length === 0 && !activity.changes) return;
		const record = deriveRecord(text, activity);
		if (!record) return;
		try {
			const root = process.env.KASA_ROOT ?? join(homedir(), "Kasa");
			// Scratch runs (tests, probes in the temp folder) stay out of the real handoff that every fresh
			// session reads. A vault that is itself in the temp folder (a test vault) still records them.
			const tmp = tmpdir();
			const scratch = (path: string) => path === tmp || path.startsWith(`${tmp}/`);
			if (scratch(ctx.cwd ?? "") && !scratch(root)) return;
			const now = new Date();
			const project = projectTag(ctx.cwd ?? "");
			const line = formatEntry(record, now, "omp", project);
			// The deterministic line lands first, so a closed session never loses its record.
			writeLine(root, line, now);
			if (labeled) return;
			refineNext(text, record.next)
				.then((next) => {
					if (next && next !== record.next) replaceLine(root, line, formatEntry({ ...record, next }, now, "omp", project), now);
				})
				.catch((error) => pi.logger?.warn?.(`kasa-handoff jev: ${String(error)}`));
		} catch (error) {
			pi.logger?.warn?.(`kasa-handoff: ${String(error)}`);
		}
	});
}
