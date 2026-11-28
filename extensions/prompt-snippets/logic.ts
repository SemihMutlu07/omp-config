/**
 * Prompt Cockpit
 *
 * `alt+s` (or `/snippets` / `/cockpit`) opens a selector for prompt modifiers and skills,
 * mirroring the Pi cockpit: ↑ prepend snippets, ↓ append snippets, ⚡ flows, 🧩 skills.
 * Enter assembles the selections around whatever is already in the editor and
 * sends it. When the composer holds a collapsed-paste/image chip, Enter instead
 * keeps the selection and the next editor Enter wraps the expanded text, so the
 * attached content is not replaced by its chip token. Selections reset after
 * sending, except snippets marked `sticky` in their frontmatter (`sticky: true`).
 *
 * Snippet files live in ./snippets/*.md. That folder is the catalog (ported from
 * ~/.pi/agent/snippets, minus the sticky drops). ~/.pi is only a fallback when
 * this directory is missing. Frontmatter: name, description, placement
 * (prepend|append), order, sticky, alias.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WIDTH = { countAnsiEscapeCodes: false, ambiguousIsNarrow: true } as const;
const LOCK_MASK = 64 + 128;

/** Test and fallback measure. The extension passes omp's host `visibleWidth` at runtime. */
export function visibleWidth(text: string): number {
	if (!text) return 0;
	return Bun.stringWidth(text, WIDTH);
}

/** Cut to `maxWidth` cells. Ellipsis matches the old truncateToWidth default. */
export function truncate(text: string, maxWidth: number): string {
	const limit = Math.max(0, maxWidth | 0);
	if (limit === 0 || !text) return "";
	if (visibleWidth(text) <= limit) return text;
	const ellipsis = limit > 1 ? "…" : "";
	const budget = limit - visibleWidth(ellipsis);
	let out = "";
	let width = 0;
	let i = 0;
	while (i < text.length) {
		if (text.charCodeAt(i) === 0x1b) {
			const end = text.indexOf("m", i);
			const seq = end === -1 ? text.slice(i) : text.slice(i, end + 1);
			out += seq;
			i += seq.length;
			if (end === -1) break;
			continue;
		}
		const piece = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.slice(i))][0]?.segment ?? text[i]!;
		const pieceWidth = visibleWidth(piece);
		if (width + pieceWidth > budget) break;
		out += piece;
		width += pieceWidth;
		i += piece.length;
	}
	return out + ellipsis + (out.includes("\x1b[") ? "\x1b[0m" : "");
}

const KEY_SEQUENCES: Record<string, string[]> = {
	escape: ["\x1b", "\x1b\x1b", "\x1b[27u"],
	return: ["\r", "\n", "\x1bOM", "\x1b[13u", "\x1b[57414u"],
	up: ["\x1b[A", "\x1bOA", "\x1b[1;1A", "\x1b[57419u"],
	down: ["\x1b[B", "\x1bOB", "\x1b[1;1B", "\x1b[57420u"],
	tab: ["\t", "\x1b[9u"],
};

/** Rows objects receive raw input. Named keys plus kitty/xterm printables (space, c, 1-9). */
export function cockpitKey(data: string): string {
	for (const [name, sequences] of Object.entries(KEY_SEQUENCES)) {
		if (sequences.includes(data)) return name;
	}
	if (data.length === 1) return data;
	const csi = data.match(/^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/);
	if (csi && csi[5] !== "3") {
		const mod = ((csi[4] ? Number(csi[4]) : 1) - 1) & ~LOCK_MASK;
		const cp = Number(csi[1]);
		if (mod === 0 && cp >= 32 && cp <= 126) return String.fromCharCode(cp);
	}
	const other = data.match(/^\x1b\[27;(\d+);(\d+)~$/);
	if (other && ((Number(other[1]) - 1) & ~LOCK_MASK) === 0) {
		const cp = Number(other[2]);
		if (cp >= 32 && cp <= 126) return String.fromCharCode(cp);
	}
	return "";
}

const localSnippetDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "snippets");
const piSnippetDir = path.join(os.homedir(), ".pi", "agent", "snippets");
/** Repo catalog wins. A live Pi merge would put back dil.md and short-visual.md (dropped in 9c85656). */
export const SNIPPET_DIR = fs.existsSync(localSnippetDir) ? localSnippetDir : piSnippetDir;
export const SKILL_ROOT = path.join(os.homedir(), ".agents", "skills");
export const BADGE_WIDGET = "snippets-badges";

/**
 * The composer keeps a large paste (and image attachments) as a chip and stores
 * the real content behind it. `ctx.ui.getEditorText()` returns the raw buffer
 * (`getText()`), so the chip token appears verbatim: OMP writes
 * `<chip glyph> #<n>`, where the glyph comes from the active symbol set —
 * unicode 📄/📷/🎬, nerd \uF15C/\uF03E/\uF008, ascii txt/img/vid.
 * Placeholder spellings from other builds (`[Paste #1, +44 lines]`,
 * `[Image #1, 800x600]`) are matched too.
 *
 * Detection is deliberately loose: a false positive only defers the send by one
 * Enter, while a false negative sends the placeholder and loses the pasted text.
 */
export const COLLAPSED_BUFFER_MARKER =
	/\[(?:paste|image)\s*#\d+(?:[,\s][^\]]*)?\]|\u{1F4C4}|\u{1F4F7}|\u{1F3AC}|\u{F15C}|\u{F03E}|\u{F008}|(?<![\w-])(?:txt|img|vid) #[1-9]\d*/iu;

export function hasCollapsedMarker(text: string): boolean {
	return COLLAPSED_BUFFER_MARKER.test(text);
}

export type Snippet = {
	id: string;
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	sticky: boolean;
	alias?: string;
	body: string;
};

export type Item = {
	id: string;
	label: string;
	hint: string;
	body: string;
	skills?: string[];
	isWorkflow?: boolean;
	sticky: boolean;
};

export type Section = {
	title: string;
	color: "accent" | "warning" | "success";
	items: Item[];
};

export type CuratedSkill = {
	name: string;
	label: string;
	description: string;
	also?: string[];
};

/** Curated skills, mirrors the cockpit list. Each name must exist on disk. */
export const CURATED_SKILLS: CuratedSkill[] = [
	{
		name: "grill",
		label: "plan → kur → kanıtla",
		description: "grill + gauntlet-loop",
		also: ["gauntlet-loop"],
	},
	{
		name: "grill",
		label: "fikir doğrula",
		description: "Formla sıkı sorgula: tasarım ağacı, tur tur sorular, fikir kararı",
	},
	{
		name: "research-before-build",
		label: "research-before-build",
		description: "Önce mevcut örnekleri araştır, seçenek göster",
	},
	{
		name: "delegate-wave",
		label: "delege et",
		description: "Okuma/taramayı alt ajana ver; karar ve review ana oturumda",
	},
];

export function parseSnippet(file: string, raw: string): Snippet | null {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return null;

	const meta: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
		if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
	}

	const body = match[2].trim();
	if (!body) return null;

	const order = Number.parseInt(meta.order ?? "", 10);
	return {
		id: file,
		name: meta.name || file.replace(/\.md$/i, ""),
		description: meta.description ?? "",
		placement: meta.placement === "prepend" ? "prepend" : "append",
		order: Number.isFinite(order) ? order : 9999,
		sticky: meta.sticky === "true",
		alias: meta.alias ? meta.alias.replace(/^;/, "").toLowerCase() : undefined,
		body,
	};
}

function readSnippetDir(dir: string, into: Map<string, Snippet>): void {
	if (!fs.existsSync(dir)) return;
	for (const file of fs.readdirSync(dir)) {
		if (!file.endsWith(".md")) continue;
		try {
			const parsed = parseSnippet(file, fs.readFileSync(path.join(dir, file), "utf8"));
			if (parsed) into.set(file, parsed);
		} catch {
			// an unreadable snippet is skipped, not fatal
		}
	}
}

/** One folder: `customDir` in tests, otherwise the repo catalog (Pi only if that dir is missing). */
export function loadSnippets(customDir?: string): Snippet[] {
	const byFile = new Map<string, Snippet>();
	readSnippetDir(customDir ?? SNIPPET_DIR, byFile);
	return [...byFile.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

/**
 * Expands a leading `;alias` token into the snippet body. Returns null when the
 * text is not an alias or no snippet declares it, so callers can pass the text
 * through untouched. Alias wins over editor text order: a prepend snippet keeps
 * the typed remainder below it, an append snippet keeps it above.
 */
export function expandAlias(text: string, snippets: Snippet[] = loadSnippets()): string | null {
	const match = text.match(/^\s*;([\w-]+)(?:\s+([\s\S]*))?$/);
	if (!match) return null;
	const alias = match[1].toLowerCase();
	const snippet = snippets.find((s) => s.alias === alias);
	if (!snippet) return null;
	const rest = (match[2] ?? "").trim();
	return snippet.placement === "prepend"
		? [snippet.body, rest].filter(Boolean).join("\n\n")
		: [rest, snippet.body].filter(Boolean).join("\n\n");
}

export function skillPath(name: string): string {
	return path.join(SKILL_ROOT, name, "SKILL.md");
}

export function loadSkills(): Item[] {
	return CURATED_SKILLS.filter((skill) =>
		[skill.name, ...(skill.also ?? [])].every((name) => fs.existsSync(skillPath(name))),
	).map((skill) => ({
		id: `skill:${skill.label}`,
		label: skill.label,
		hint: skill.description,
		body: [skill.name, ...(skill.also ?? [])].map((name) => skillPath(name)).join("\n"),
		skills: [skill.name, ...(skill.also ?? [])],
		sticky: false,
	}));
}

/** Orchestration flows (Pi's Alt+S workflows), worded for omp's `task` tool and its agent names. */
const ORCHESTRATION_FLOWS: { id: string; label: string; description: string; body: string; skills?: string[] }[] = [
	{
		id: "flow:single-thread",
		label: "1 · Tek Ajan",
		description: "Küçük ve net iş: tek oturumda doğrudan bitir",
		body: "Workflow [Single Thread]: Execute directly in one clean thread with minimal scope and deterministic verification.",
	},
	{
		id: "flow:builder-verifier",
		label: "2 · Yap + Doğrula",
		description: "Kodu yaz, sonra ayrı test/kanıt kontrolünden geçir",
		body: "Workflow [Builder + Verifier]: Implement the minimal diff, then run verification through the `task` tool with agent `reviewer` (read-only) before claiming done.",
		skills: ["gauntlet-loop"],
	},
	{
		id: "flow:split-lanes",
		label: "3 · İşi Böl (Paralel)",
		description: "Birbirine değmeyen 2-3 parçayı aynı anda yap",
		body: "Workflow [Split Lanes]: Run independent tracks as concurrent entries of one `task` call (at most 5 subagents). Read-only lanes use agent `scout`; writing lanes use agent `task` with non-overlapping file ownership. Use only agent names that exist (scout, task, reviewer, security-reviewer, sonic). Then verify the merged state once.",
	},
	{
		id: "flow:best-of-n",
		label: "4 · 2-3 Yol Kıyasla",
		description: "Önce 2-3 farklı yaklaşım öner, en iyisini seç",
		body: "Workflow [Best of N]: Explore 2-3 distinct viable approaches, state trade-offs concisely, then pick one before editing.",
		skills: ["research-before-build"],
	},
	{
		id: "flow:council",
		label: "5 · Çoklu İnceleme",
		description: "Kritik iş: risk, regresyon ve arayüzden gözden geçir",
		body: "Workflow [Council / Reviewers]: Grill unknowns first. Then run the review through the `task` tool with agent `reviewer` (and `security-reviewer` for security or data boundaries) and fix only what it proves. Use only agent names that exist.",
		skills: ["grill", "code-review"],
	},
];

function loadWorkflows(): Item[] {
	return ORCHESTRATION_FLOWS.filter((flow) => (flow.skills ?? []).every((name) => fs.existsSync(skillPath(name)))).map(
		(flow) => ({
			id: flow.id,
			label: flow.label,
			hint: flow.description,
			body: flow.body,
			skills: flow.skills,
			isWorkflow: true,
			sticky: false,
		}),
	);
}

export function buildSections(snippets: Snippet[] = loadSnippets()): Section[] {
	const toItem = (s: Snippet): Item => ({
		id: `snippet:${s.id}`,
		label: s.name,
		hint: s.description,
		body: s.body,
		sticky: s.sticky,
	});

	const prepend = snippets.filter((s) => s.placement === "prepend").map(toItem);
	const append = snippets.filter((s) => s.placement === "append").map(toItem);

	const sections: Section[] = [];
	if (prepend.length > 0) sections.push({ title: "↑ Prepend Modifiers", color: "accent", items: prepend });
	if (append.length > 0) sections.push({ title: "↓ Append Modifiers", color: "warning", items: append });
	const flows = loadWorkflows();
	if (flows.length > 0) sections.push({ title: "⚡ Akışlar", color: "accent", items: flows });
	const skills = loadSkills();
	if (skills.length > 0) sections.push({ title: "🧩 Skills", color: "success", items: skills });
	return sections;
}

export interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export function formatBadges(
	sections: Section[],
	isActive: (item: Item) => boolean,
	theme: ThemeLike,
): string[] {
	const items = sections.flatMap((s) => s.items).filter(isActive);
	if (items.length === 0) return [];
	return [items.map((item) => theme.fg("accent", `[${item.label}]`)).join(" ")];
}

export function assemblePrompt(
	sections: Section[],
	isActive: (item: Item) => boolean,
	editorText: string,
	/** Sticky snippets arrive through the input handler; a submitted message must not repeat them. */
	skipSticky = false,
): string {
	const items = sections
		.flatMap((s) => s.items)
		.filter(isActive)
		.filter((item) => !skipSticky || !item.sticky);
	const prependSection = sections.find((s) => s.title.startsWith("↑"));
	const isPrepend = (id: string) => prependSection?.items.some((item) => item.id === id) ?? false;

	const skillLines: string[] = [];
	const workflowBodies: string[] = [];
	for (const item of items) {
		if (item.isWorkflow) workflowBodies.push(item.body);
		for (const name of item.skills ?? []) {
			skillLines.push(`Read ${skillPath(name)} and follow it for this task.`);
		}
	}

	const snippetItems = items.filter((item) => !item.skills && !item.isWorkflow);
	const prepend = snippetItems.filter((item) => isPrepend(item.id)).map((item) => item.body);
	const append = snippetItems.filter((item) => !isPrepend(item.id)).map((item) => item.body);

	return [...skillLines, ...workflowBodies, ...prepend, editorText.trim(), ...append].filter(Boolean).join("\n\n");
}

export function stickyTail(
	snippets: Snippet[] = loadSnippets(),
	disabled: Set<string> = new Set(),
): { head: string[]; tail: string[] } {
	const sticky = snippets.filter((s) => s.sticky && !disabled.has(`snippet:${s.id}`));
	return {
		head: sticky.filter((s) => s.placement === "prepend").map((s) => s.body),
		tail: sticky.filter((s) => s.placement === "append").map((s) => s.body),
	};
}

export interface CockpitComponent {
	cursor: number;
	detail: boolean;
	working: { enabled: Set<string>; disabled: Set<string> };
	items: Item[];
	render: (width: number) => string[];
	handleInput: (data: string) => void;
	isActive: (item: Item) => boolean;
}

export function createCockpitComponent(options: {
	sections: Section[];
	initialEnabled?: Set<string>;
	initialDisabled?: Set<string>;
	theme: ThemeLike;
	tui?: { requestRender: () => void; terminal?: { rows?: number; cols?: number } };
	truncate?: (text: string, width: number) => string;
	visibleWidth?: (text: string) => number;
	done: (result: { confirmed: boolean; enabled: Set<string>; disabled: Set<string> } | null) => void;
}): CockpitComponent {
	const { sections, theme, tui, done } = options;
	const truncateToWidth = options.truncate ?? truncate;
	const measureWidth = options.visibleWidth ?? visibleWidth;
	const items = sections.flatMap((s) => s.items);
	const enabled = new Set<string>(options.initialEnabled ?? []);
	const disabled = new Set<string>(options.initialDisabled ?? []);

	let cursor = 0;
	let detail = false;

	function isActive(item: Item): boolean {
		if (disabled.has(item.id)) return false;
		return item.sticky || enabled.has(item.id);
	}

	function render(width: number): string[] {
		const lines: string[] = [];
		const on = items.filter(isActive);

		const title = `${theme.fg("accent", "── Prompt Cockpit ")}${theme.fg("dim", "─".repeat(Math.max(1, width - 18)))}`;
		lines.push(truncateToWidth(title, width));

		let index = 0;
		for (const section of sections) {
			const sectionOn = section.items.filter(isActive).length;
			const gap = Math.max(1, width - measureWidth(section.title) - measureWidth(`${sectionOn}/${section.items.length}`) - 1);
			lines.push(
				truncateToWidth(
					`${theme.fg(section.color, section.title)}${" ".repeat(gap)}${theme.fg("dim", `${sectionOn}/${section.items.length}`)}`,
					width,
				),
			);

			for (const item of section.items) {
				const here = index === cursor;
				const mark = isActive(item) ? "[x]" : "[ ]";
				const pointer = here ? theme.fg("accent", "› ") : "  ";
				const label = here ? theme.bold(item.label) : item.label;
				const hint = item.hint ? ` ${theme.fg("dim", `— ${item.hint}`)}` : "";
				lines.push(truncateToWidth(`${pointer}${mark} ${label}${hint}`, width));
				index += 1;
			}
		}

		if (detail) {
			const current = items[cursor];
			lines.push(truncateToWidth(theme.fg("dim", "─".repeat(width)), width));
			for (const line of (current?.body ?? "").split("\n").slice(0, 10)) {
				lines.push(truncateToWidth(theme.fg("dim", line), width));
			}
		}

		lines.push(truncateToWidth(theme.fg("dim", "─".repeat(width)), width));
		const footer = "↑↓ gez · 1-4 bölüm · Space seç · c temizle · Tab detay · Enter gönder · Esc iptal";
		const counter = `${on.length}/${items.length}`;
		const pad = Math.max(1, width - measureWidth(footer) - measureWidth(counter));
		lines.push(truncateToWidth(theme.fg("dim", footer) + " ".repeat(pad) + theme.fg("dim", counter), width));
		return lines;
	}

	function handleInput(data: string): void {
		const key = cockpitKey(data);
		if (key === "escape") {
			done(null);
			return;
		}
		if (key === "return") {
			done({ confirmed: true, enabled, disabled });
			return;
		}
		if (key === "up") {
			cursor = (cursor - 1 + items.length) % items.length;
			tui?.requestRender();
			return;
		}
		if (key === "down") {
			cursor = (cursor + 1) % items.length;
			tui?.requestRender();
			return;
		}
		if (key === "tab") {
			detail = !detail;
			tui?.requestRender();
			return;
		}
		if (key === " ") {
			const item = items[cursor];
			if (item) {
				if (isActive(item)) {
					if (item.sticky) disabled.add(item.id);
					enabled.delete(item.id);
				} else {
					disabled.delete(item.id);
					enabled.add(item.id);
				}
			}
			tui?.requestRender();
			return;
		}
		if (key === "c" || key === "C") {
			const onCount = items.filter(isActive).length;
			if (onCount > 0) {
				enabled.clear();
				for (const item of items) {
					if (item.sticky) disabled.add(item.id);
				}
			} else {
				enabled.clear();
				disabled.clear();
			}
			tui?.requestRender();
			return;
		}
		if (/^[1-9]$/.test(key)) {
			const section = sections[Number(key) - 1];
			const first = section?.items[0];
			if (first) cursor = items.findIndex((item) => item.id === first.id);
			tui?.requestRender();
		}
	}

	return {
		get cursor() {
			return cursor;
		},
		set cursor(val: number) {
			cursor = val;
		},
		get detail() {
			return detail;
		},
		working: { enabled, disabled },
		items,
		render,
		handleInput,
		isActive,
	};
}

/** True when Enter in the cockpit must not send the chip token. */
export function deferCollapsedSend(editorText: string, activeCount: number): boolean {
	return activeCount > 0 && hasCollapsedMarker(editorText);
}

/**
 * Ingress rewrite for `input`. omp 19.2.1 applies returned `text`; omitted text
 * leaves the submission unchanged. `source: "extension"` is ignored.
 */
export function transformSubmittedText(input: {
	text: string;
	source?: string;
	armed: boolean;
	snippets: Snippet[];
	disabled: Set<string>;
	sections: Section[];
	isActive: (item: Item) => boolean;
}): { text?: string; clearSelection: boolean } {
	if (input.source === "extension") return { clearSelection: false };
	const text = input.text ?? "";
	if (!text.trim() || text.startsWith("/") || text.startsWith("!")) {
		return { clearSelection: input.armed };
	}
	const expanded = expandAlias(text, input.snippets);
	const base = expanded ?? text;
	const { head, tail } = stickyTail(input.snippets, input.disabled);
	const body = input.armed ? assemblePrompt(input.sections, input.isActive, base, true) : base;
	if (expanded === null && head.length === 0 && tail.length === 0 && !input.armed) {
		return { clearSelection: false };
	}
	return {
		text: [...head, body, ...tail].filter(Boolean).join("\n\n"),
		clearSelection: input.armed,
	};
}
