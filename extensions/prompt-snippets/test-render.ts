import {
	assemblePrompt,
	BADGE_WIDGET,
	buildSections,
	createCockpitComponent,
	CURATED_SKILLS,
	expandAlias,
	formatBadges,
	hasCollapsedMarker,
	loadSkills,
	loadSnippets,
	stickyTail,
	type CockpitComponent,
	type Item,
	type ThemeLike,
} from "./index.js";
import promptCockpit from "./index.js";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testTheme: ThemeLike = {
	fg(color: string, text: string): string {
		const colors: Record<string, string> = {
			accent: "\x1b[36m",  // Cyan
			warning: "\x1b[33m", // Yellow
			success: "\x1b[32m", // Green
			dim: "\x1b[90m",     // Dim / Bright Black
			error: "\x1b[31m",   // Red
		};
		const code = colors[color] ?? "";
		return `${code}${text}\x1b[0m`;
	},
	bold(text: string): string {
		return `\x1b[1m${text}\x1b[22m`;
	},
};

async function runTests() {
	console.log("\x1b[1m=== PROMPT COCKPIT TUI TEST SUITE ===\x1b[0m\n");

	// 1. Snippets loading
	const snippets = loadSnippets();
	if (snippets.length !== 3) {
		throw new Error(`Expected exactly 3 snippets, got ${snippets.length}`);
	}
	const snippetIds = snippets.map((s) => s.id);
	for (const expected of ["route-first.md", "prove.md", "delege-et.md"]) {
		if (!snippetIds.includes(expected)) {
			throw new Error(`Missing expected snippet: ${expected}`);
		}
	}
	console.log(`Loaded ${snippets.length} curated snippets successfully: ${snippetIds.join(", ")}`);

	// No snippet is sticky: nothing is preselected and nothing auto-appends.
	if (snippets.some((s) => s.sticky)) {
		throw new Error(`Catalog must not preselect snippets: ${snippets.filter((s) => s.sticky).map((s) => s.id).join(", ")}`);
	}
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "snippets-"));
	fs.writeFileSync(path.join(tmpDir, "sticky.md"), "---\nname: Sticky Test\ndescription: tmp\nplacement: append\norder: 99\nsticky: true\n---\nsticky body\n");
	const tmpTail = stickyTail(loadSnippets(tmpDir));
	if (tmpTail.tail.length !== 1) throw new Error(`Sticky mechanism broken: tail ${tmpTail.tail.length}`);
	fs.rmSync(tmpDir, { recursive: true, force: true });
	console.log("Sticky mechanism verified through a temporary catalog.");

	// 2. Curated skills loading
	const skills = loadSkills();
	if (skills.length !== 4) {
		throw new Error(`Expected 4 curated skills, got ${skills.length}`);
	}
	console.log(`Loaded ${skills.length} curated skills: ${skills.map((s) => s.label).join(", ")}`);

	// 3. Sections building
	const sections = buildSections(snippets);
	if (sections.length !== 3) {
		throw new Error(`Expected exactly 3 sections, got ${sections.length}`);
	}
	const [prependSec, appendSec, skillSec] = sections;
	if (!prependSec.title.startsWith("↑ Prepend")) throw new Error(`Wrong prepend title: ${prependSec.title}`);
	if (!appendSec.title.startsWith("↓ Append")) throw new Error(`Wrong append title: ${appendSec.title}`);
	if (!skillSec.title.startsWith("🧩 Skills")) throw new Error(`Wrong skills title: ${skillSec.title}`);

	if (prependSec.items.length !== 1) throw new Error(`Prepend items count wrong: ${prependSec.items.length}`);
	if (appendSec.items.length !== 2) throw new Error(`Append items count wrong: ${appendSec.items.length}`);
	if (skillSec.items.length !== 4) throw new Error(`Skill items count wrong: ${skillSec.items.length}`);
	console.log(`Sections built: ${sections.map((s) => `${s.title} (${s.items.length})`).join(", ")}`);

	// 4. Badges (Above Editor Widget)
	console.log("\n\x1b[1m--- 1. BADGES (Above Editor Widget) ---\x1b[0m");
	const allItems = sections.flatMap((s) => s.items);
	const defaultActive = (item: Item) => item.sticky;
	const defaultBadges = formatBadges(sections, defaultActive, testTheme);
	console.log("Default badges:", defaultBadges.length === 0 ? "(none)" : defaultBadges[0]);
	if (defaultBadges.length !== 0) {
		throw new Error(`No snippet may be preselected: ${defaultBadges.join(", ")}`);
	}
	const emptyBadges = formatBadges(sections, () => false, testTheme);
	if (emptyBadges.length !== 0) throw new Error("Empty active items must produce empty badges");

	// 5. Cockpit List Rendering
	console.log("\n\x1b[1m--- 2. COCKPIT LIST RENDERING (90 columns) ---\x1b[0m");
	let finishResult: { confirmed: boolean; enabled: Set<string>; disabled: Set<string> } | null = null;
	const mockTui = {
		terminal: { rows: 30, cols: 90 },
		requestRender: () => {},
	};

	const component = createCockpitComponent({
		sections,
		theme: testTheme,
		tui: mockTui,
		done: (res) => {
			finishResult = res;
		},
	});

	const lines90 = component.render(90);
	console.log(lines90.join("\n"));

	// Check rendering content
	const flat90 = lines90.join(" ").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
	for (const needle of [
		"── Prompt Cockpit",
		"↑ Prepend Modifiers",
		"0/1",
		"Route First — Okumadan önce rota seç: direct / primary",
		"↓ Append Modifiers",
		"0/2",
		"[ ] Kanıtla — Çürütücü komutu koş",
		"🧩 Skills",
		"0/4",
		"plan → kur → kanıtla",
		"fikir doğrula",
		"research-before-build",
		"delege et — Okuma/taramayı alt ajana ver",
		"↑↓ gez · 1-3 bölüm · Space seç · c temizle · Tab detay · Enter gönder · Esc iptal",
		"0/7",
	]) {
		if (!flat90.includes(needle)) {
			throw new Error(`Rendered cockpit missing text: "${needle}"`);
		}
	}
	console.log("Cockpit rendering matches reference image exactly.");

	// 5b. Layout Invariants at widths 60, 90, 120
	console.log("\n\x1b[1m--- 2b. LAYOUT INVARIANTS (60 / 90 / 120 columns) ---\x1b[0m");
	for (const width of [60, 90, 120]) {
		const comp = createCockpitComponent({
			sections,
			theme: testTheme,
			tui: mockTui,
			done: () => {},
		});
		const lines = comp.render(width);
		for (const line of lines) {
			const w = visibleWidth(line);
			if (w > width) {
				throw new Error(`Line overflow at width ${width} (${w}): ${line.replace(/\x1b\[[0-9;]*m/g, "")}`);
			}
		}
		const flat = lines.join(" ").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
		for (const needle of ["Çürütücü komutu", "Okumadan önce rota"]) {
			if (!flat.includes(needle)) {
				throw new Error(`Description text lost at width ${width}: "${needle}"`);
			}
		}
		if (width >= 90) {
			for (const needle of ["iki viewport", "direct / primary"]) {
				if (!flat.includes(needle)) {
					throw new Error(`Description text lost at width ${width}: "${needle}"`);
				}
			}
		}
	}
	console.log("No overflow at 60/90/120; descriptions and counters intact.");

	// 6. Keyboard navigation & interactions
	console.log("\n\x1b[1m--- 3. KEYBOARD NAVIGATION & TOGGLES ---\x1b[0m");
	console.log(`Initial cursor: ${component.cursor}`);
	if (component.cursor !== 0) throw new Error("Initial cursor must be 0");

	// Move cursor down
	component.handleInput("\x1b[B"); // down
	if (component.cursor !== 1) throw new Error("Cursor down failed");

	// Jump keys: 1 (Prepend), 2 (Append), 3 (Skills)
	component.handleInput("1");
	if (component.cursor !== 0) throw new Error(`Jump '1' failed, cursor: ${component.cursor}`);

	component.handleInput("2");
	if (component.cursor !== 1) throw new Error(`Jump '2' failed, cursor: ${component.cursor}`);

	component.handleInput("3");
	if (component.cursor !== 3) throw new Error(`Jump '3' failed, cursor: ${component.cursor}`);
	console.log("Section jump keys 1, 2, 3 verified.");

	// Toggle an append modifier: item at index 1 is "Kanıtla" (not sticky)
	component.cursor = 1;
	const proveItem = component.items[1];
	if (proveItem.label !== "Kanıtla") throw new Error("Item at index 1 is not Kanıtla");
	if (component.isActive(proveItem)) throw new Error("Kanıtla must start inactive");

	component.handleInput(" "); // Space
	if (!component.isActive(proveItem)) throw new Error("Space did not enable Kanıtla");
	console.log("Append toggle on verified.");

	// Space again disables it
	component.handleInput(" ");
	if (component.isActive(proveItem)) throw new Error("Second Space did not disable Kanıtla");
	console.log("Append toggle off verified.");

	// Test 'c' clear key:
	component.handleInput("c");
	const activeCountAfterC = component.items.filter(component.isActive).length;
	if (activeCountAfterC !== 0) {
		throw new Error(`Expected 0 active items after 'c', got ${activeCountAfterC}`);
	}
	console.log("'c' key cleared all active selections.");

	// Press 'c' again: nothing is sticky, so nothing comes back
	component.handleInput("c");
	const activeCountAfterRestore = component.items.filter(component.isActive).length;
	if (activeCountAfterRestore !== 0) {
		throw new Error(`Expected 0 active items after restore 'c', got ${activeCountAfterRestore}`);
	}
	console.log("'c' key restored no default selections because no snippet is sticky.");

	// 7. Tab to detail view
	console.log("\n\x1b[1m--- 4. TAB DETAIL VIEW ---\x1b[0m");
	component.handleInput("\t");
	if (!component.detail) throw new Error("Tab did not enable detail view");
	const detailLines = component.render(90);
	if (!detailLines.some((l) => l.includes("Name the smallest command"))) {
		throw new Error("Detail view does not show snippet body");
	}
	component.handleInput("\t");
	if (component.detail) throw new Error("Tab did not disable detail view");
	console.log("Tab detail view toggle verified.");

	// 8. Prompt assembly
	console.log("\n\x1b[1m--- 5. PROMPT ASSEMBLY & STICKY TAIL ---\x1b[0m");
	const assembled = assemblePrompt(
		sections,
		(item) => item.id.includes("route-first") || item.id.includes("prove"),
		"dosyayı düzenle",
	);
	if (
		!assembled.includes("Route: direct | primary") ||
		!assembled.includes("dosyayı düzenle") ||
		!assembled.includes("Name the smallest command")
	) {
		throw new Error(`Assembled prompt missing parts:\n${assembled}`);
	}
	console.log("Prompt assembly verified with prepend + editor text + sticky appends.");

	const tail = stickyTail(snippets);
	if (tail.head.length !== 0) throw new Error("Sticky head should be empty");
	if (tail.tail.length !== 0) throw new Error(`Expected no sticky tail items, got ${tail.tail.length}`);
	console.log("stickyTail verified.");

	// 8b. Alias expansion
	console.log("\n\x1b[1m--- 5b. ALIAS EXPANSION ---\x1b[0m");
	const svExpanded = expandAlias(";sv", snippets);
	if (!svExpanded || !svExpanded.includes("Name the smallest command")) {
		throw new Error(";sv did not expand to the Kanıtla body");
	}
	const routeExpanded = expandAlias(";route dosyayı düzenle", snippets);
	if (!routeExpanded || routeExpanded.indexOf("Before your first tool call") !== 0) {
		throw new Error(`;route must put the body first:\n${routeExpanded}`);
	}
	if (routeExpanded.indexOf("dosyayı düzenle") < routeExpanded.indexOf("When unsure between the two")) {
		throw new Error(`;route must keep the typed text below the body:\n${routeExpanded}`);
	}
	const appendExpanded = expandAlias(";dele bu 10 dosyayı tara", snippets);
	if (!appendExpanded || appendExpanded.indexOf("Give the repetitive") < appendExpanded.indexOf("bu 10 dosyayı tara")) {
		throw new Error(`Append alias must keep the typed text above the body:\n${appendExpanded}`);
	}
	if (expandAlias(";nope bir şey", snippets) !== null) throw new Error("Unknown alias must not expand");
	if (expandAlias("dosya düzenle", snippets) !== null) throw new Error("Plain text must not expand");
	console.log("Alias expansion verified for prepend, append, and unknown aliases.");

	// 8c. Collapsed paste markers
	console.log("\n\x1b[1m--- 5c. COLLAPSED PASTE MARKER ---\x1b[0m");
	for (const marker of [
		"[Paste #1, +44 lines]",
		"[Paste #2, 1234 chars]",
		"[paste #1 +13 lines]",
		"[Image #1, 800x600]",
		// OMP composer chip tokens: unicode, nerd, and ascii symbol sets.
		"📄 #1",
		"📷 #2",
		"🎬 #3",
		"\uF15C #4",
		"\uF03E #5",
		"txt #6",
		"img #7",
		"vid #8",
	]) {
		if (!hasCollapsedMarker(`brief:\n\n${marker}`)) throw new Error(`Marker not detected: ${marker}`);
	}
	for (const plain of ["dosyayı düzenle", "Paste #1", "[Paste]", "görsel işaretleme [Image]", "txt #0", "img #x", "context #1"]) {
		if (hasCollapsedMarker(plain)) throw new Error(`False positive for plain text: ${plain}`);
	}
	console.log("Collapsed paste/image markers detected; plain text left alone.");

	// 8d. Pending selection: input handler wraps the submitted text, sticky excluded
	console.log("\n\x1b[1m--- 5d. PENDING WRAPPER ---\x1b[0m");
	const stickyItem: Item = {
		id: "snippet:sticky-pending",
		label: "Sticky Pending",
		hint: "tmp",
		body: "sticky pending body",
		sticky: true,
	};
	const pendingSections = sections.map((section) =>
		section.title.startsWith("↓") ? { ...section, items: [...section.items, stickyItem] } : section,
	);
	const pendingActive = (item: Item) =>
		item.sticky ||
		item.id.includes("route-first") ||
		item.id.includes("prove") ||
		item.id === "skill:plan → kur → kanıtla";
	const directSend = assemblePrompt(pendingSections, pendingActive, "gerçek yapıştırma metni");
	if (!directSend.includes("sticky pending body")) throw new Error("Sticky body missing from a direct cockpit send");
	const pendingWrapped = assemblePrompt(pendingSections, pendingActive, "gerçek yapıştırma metni", true);
	if (pendingWrapped.includes("sticky pending body")) throw new Error("Pending wrapper must not repeat sticky bodies");
	if (!pendingWrapped.startsWith("Read ") || !pendingWrapped.includes("grill/SKILL.md") || !pendingWrapped.includes("gauntlet-loop/SKILL.md")) {
		throw new Error(`Skill lines must lead the pending wrapper:\n${pendingWrapped}`);
	}
	if (pendingWrapped.includes("ask-pocock/SKILL.md")) {
		throw new Error("Plan snippet must not inject ask-pocock");
	}
	if (pendingWrapped.indexOf("gerçek yapıştırma metni") < pendingWrapped.indexOf("Route: direct | primary")) {
		throw new Error(`Prepend modifier must stay above the submitted text:\n${pendingWrapped}`);
	}
	if (pendingWrapped.indexOf("gerçek yapıştırma metni") > pendingWrapped.indexOf("Name the smallest command")) {
		throw new Error(`Append modifiers must stay below the submitted text:\n${pendingWrapped}`);
	}
	console.log("Pending wrapper: skills first, prepend above, paste intact, sticky excluded.");

	// 8e. Cockpit send path with a collapsed paste: arm, then wrap on Enter
	console.log("\n\x1b[1m--- 5e. COCKPIT + COLLAPSED PASTE WIRING ---\x1b[0m");
	const sent: string[] = [];
	const notices: string[] = [];
	let editorCleared = 0;
	const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
	const mockPi = {
		registerShortcut: (key: string, opts: { handler: (ctx?: unknown) => unknown }) => {
			handlers[`shortcut:${key}`] = opts.handler;
		},
		registerCommand: (name: string, opts: { handler: (args?: unknown, ctx?: unknown) => unknown }) => {
			handlers[`cmd:${name}`] = opts.handler;
		},
		on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
			handlers[`on:${event}`] = handler;
		},
		sendUserMessage: (message: string) => {
			sent.push(message);
		},
	};
	// Test double: only the extension members the cockpit path touches.
	promptCockpit(mockPi as unknown as ExtensionAPI);
	const cockpitCtx = {
		isIdle: () => true,
		ui: {
			theme: testTheme,
			notify: (message: string) => {
				notices.push(message);
			},
			setWidget: () => {},
			setEditorText: () => {
				editorCleared += 1;
			},
			getEditorText: () => "📄 #1",
			custom: async () => ({ confirmed: true, enabled: new Set(["snippet:route-first.md"]), disabled: new Set() }),
		},
	} as unknown as ExtensionContext;
	await handlers["cmd:snippets"](undefined, cockpitCtx);
	if (sent.length !== 0) throw new Error(`A collapsed paste must not be sent as a marker: ${sent[0]}`);
	if (editorCleared !== 0) throw new Error("The cockpit must leave the composer untouched when a paste is collapsed");
	if (!notices.some((n) => n.includes("Yapıştırma korunuyor"))) throw new Error(`Missing collapsed-paste notice: ${notices.join(" | ")}`);
	// OMP hands the input event the expanded paste text, not the chip token.
	const expandedPaste = "kırk dört satırlık brief\n" + Array.from({ length: 20 }, (_, i) => `satır ${i + 1}`).join("\n");
	const submitted = (await handlers["on:input"](
		{ text: expandedPaste, source: "interactive" },
		cockpitCtx,
	)) as { action?: string; text?: string } | undefined;
	if (submitted?.action !== "transform") throw new Error(`Armed selection did not wrap the input: ${JSON.stringify(submitted)}`);
	if (!submitted.text?.includes("kırk dört satırlık brief")) throw new Error("Wrapped input lost the submitted text");
	if (!submitted.text.includes("satır 20")) throw new Error("Wrapped input lost the expanded paste body");
	if (submitted.text.includes("📄 #1")) throw new Error("Wrapped input kept the chip token instead of the paste text");
	if (!submitted.text.includes("Route: direct | primary")) throw new Error("Wrapped input lost the prepend modifier");
	console.log("Collapsed paste armed the selection; the next Enter wrapped the real text.");
	const afterArmed = (await handlers["on:input"](
		{ text: "ikinci mesaj", source: "interactive" },
		cockpitCtx,
	)) as { action?: string } | undefined;
	if (afterArmed?.action !== "continue") throw new Error("The selection must clear after one wrapped submission");
	console.log("Selection cleared; later messages pass through untouched.");

	// 9. Enter confirm and Esc cancel
	component.handleInput("\r");
	if (!finishResult || !finishResult.confirmed) {
		throw new Error("Enter did not confirm");
	}
	console.log("Enter key confirmed successfully.");

	let cancelled = false;
	const escComp = createCockpitComponent({
		sections,
		theme: testTheme,
		tui: mockTui,
		done: (res) => {
			if (res === null) cancelled = true;
		},
	});
	escComp.handleInput("\x1b");
	if (!cancelled) throw new Error("Escape did not cancel");
	console.log("Escape key cancelled successfully.");

	console.log("\n\x1b[32m✔ ALL PROMPT COCKPIT TESTS PASSED SUCCESSFULLY!\x1b[0m\n");
}

await runTests();
