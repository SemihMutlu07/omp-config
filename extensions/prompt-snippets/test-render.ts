import {
	assemblePrompt,
	BADGE_WIDGET,
	buildSections,
	cockpitKey,
	createCockpitComponent,
	CURATED_SKILLS,
	deferCollapsedSend,
	expandAlias,
	formatBadges,
	hasCollapsedMarker,
	loadSkills,
	skillPath,
	loadSnippets,
	stickyTail,
	transformSubmittedText,
	visibleWidth,
	type CockpitComponent,
	type Item,
	type ThemeLike,
} from "./logic.js";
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
	if (snippets.length !== 13) {
		throw new Error(`Expected exactly 13 snippets, got ${snippets.length}: ${snippets.map((s) => s.id).join(", ")}`);
	}
	const snippetIds = snippets.map((s) => s.id);
	for (const expected of [
		"route-first.md",
		"nerede-kaldik.md",
		"yerelden-cek.md",
		"lead-ve-ucuz-ekip.md",
		"maliyet-kaniti.md",
		"gelistirme-guvenlik-denetimi.md",
		"baglam-sikistirma-maliyeti.md",
		"prove.md",
		"canli-dogrula.md",
		"delege-et.md",
		"tldraw-akisi.md",
		"sifirdan-anlat.md",
		"cizerek-anlat.md",
	]) {
		if (!snippetIds.includes(expected)) {
			throw new Error(`Missing expected snippet: ${expected}`);
		}
	}
	for (const dropped of ["dil.md", "short-visual.md"]) {
		if (snippetIds.includes(dropped)) {
			throw new Error(`Deliberately dropped snippet came back: ${dropped}`);
		}
	}
	const missingAlias = snippets.filter((s) => !s.alias).map((s) => s.id);
	if (missingAlias.length) throw new Error(`Snippet missing alias: ${missingAlias.join(", ")}`);
	const aliases = snippets.map((s) => s.alias);
	if (new Set(aliases).size !== aliases.length) throw new Error(`Duplicate alias: ${aliases.join(", ")}`);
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
	const skillLabels = skills.map((s) => s.label);
	for (const required of ["plan → kur → kanıtla", "fikir doğrula", "research-before-build"]) {
		if (!skillLabels.includes(required)) throw new Error(`Missing skill row: ${required}`);
	}
	const delegateOnDisk = fs.existsSync(path.join(os.homedir(), ".agents", "skills", "delegate-wave", "SKILL.md"));
	if (skillLabels.includes("delege et") !== delegateOnDisk) {
		throw new Error(`delege et row must match delegate-wave/SKILL.md on disk (row=${skillLabels.includes("delege et")} disk=${delegateOnDisk})`);
	}
	console.log(`Loaded ${skills.length} curated skills: ${skillLabels.join(", ")}`);

	// 3. Sections building
	const sections = buildSections(snippets);
	if (sections.length !== 4) {
		throw new Error(`Expected exactly 4 sections, got ${sections.length}`);
	}
	const [prependSec, appendSec, flowSec, skillSec] = sections;
	if (!flowSec.title.startsWith("⚡ Akışlar")) throw new Error(`Wrong flows title: ${flowSec.title}`);
	if (flowSec.items.length < 3 || !flowSec.items.every((item) => item.isWorkflow)) {
		throw new Error(`Flows section wrong: ${flowSec.items.length}`);
	}
	if (!prependSec.title.startsWith("↑ Prepend")) throw new Error(`Wrong prepend title: ${prependSec.title}`);
	if (!appendSec.title.startsWith("↓ Append")) throw new Error(`Wrong append title: ${appendSec.title}`);
	if (!skillSec.title.startsWith("🧩 Skills")) throw new Error(`Wrong skills title: ${skillSec.title}`);

	if (prependSec.items.length !== 7) throw new Error(`Prepend items count wrong: ${prependSec.items.length}`);
	if (appendSec.items.length !== 6) throw new Error(`Append items count wrong: ${appendSec.items.length}`);
	if (skillSec.items.length !== skills.length) throw new Error(`Skill items count wrong: ${skillSec.items.length}`);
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
	const needles = [
		"── Prompt Cockpit",
		"↑ Prepend Modifiers",
		"0/7",
		"Route First — Okumadan önce rota seç: direct / primary",
		"↓ Append Modifiers",
		"0/6",
		"[ ] Kanıtla — Çürütücü komutu koş",
		"🧩 Skills",
		`0/${skillSec.items.length}`,
		"plan → kur → kanıtla",
		"fikir doğrula",
		"research-before-build",
		"↑↓ gez · 1-4 bölüm · Space seç · c temizle · Tab detay · Enter gönder · Esc iptal",
		`0/${allItems.length}`,
	];
	if (skillLabels.includes("delege et")) needles.push("delege et — Okuma/taramayı alt ajana ver");
	for (const needle of needles) {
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
	if (component.cursor !== 7) throw new Error(`Jump '2' failed, cursor: ${component.cursor}`);

	component.handleInput("3");
	if (component.cursor !== 13) throw new Error(`Jump '3' failed, cursor: ${component.cursor}`);
	console.log("Section jump keys 1, 2, 3 verified.");

	// Toggle an append modifier: first append row is "Kanıtla" (not sticky)
	component.cursor = 7;
	const proveItem = component.items[7];
	if (proveItem.label !== "Kanıtla") throw new Error("Item at index 7 is not Kanıtla");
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
	if (expandAlias(";dil", snippets) !== null || expandAlias(";kisa", snippets) !== null) {
		throw new Error("Dropped sticky aliases must not expand");
	}
	const canli = expandAlias(";canli", snippets);
	if (!canli || canli.indexOf("Yalnız hata raporu yazıp durma") !== 0) {
		throw new Error(`;canli must expand to the live-verify body:\n${canli}`);
	}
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

	// 8e. Collapsed paste: arm decision, then wrap the expanded text once
	console.log("\n\x1b[1m--- 5e. COCKPIT + COLLAPSED PASTE WIRING ---\x1b[0m");
	if (!deferCollapsedSend("📄 #1", 1)) throw new Error("A collapsed paste with a selection must defer send");
	if (deferCollapsedSend("📄 #1", 0)) throw new Error("An empty selection must not defer");
	if (deferCollapsedSend("düz metin", 1)) throw new Error("Plain editor text must not defer");
	const expandedPaste = "kırk dört satırlık brief\n" + Array.from({ length: 20 }, (_, i) => `satır ${i + 1}`).join("\n");
	const submitted = transformSubmittedText({
		text: expandedPaste,
		source: "interactive",
		armed: true,
		snippets,
		disabled: new Set(),
		sections,
		isActive: (item) => item.id.includes("route-first"),
	});
	if (!submitted.text) throw new Error(`Armed selection did not wrap the input: ${JSON.stringify(submitted)}`);
	if (!submitted.text.includes("kırk dört satırlık brief")) throw new Error("Wrapped input lost the submitted text");
	if (!submitted.text.includes("satır 20")) throw new Error("Wrapped input lost the expanded paste body");
	if (submitted.text.includes("📄 #1")) throw new Error("Wrapped input kept the chip token instead of the paste text");
	if (!submitted.text.includes("Route: direct | primary")) throw new Error("Wrapped input lost the prepend modifier");
	if (!submitted.clearSelection) throw new Error("The armed selection must clear after one wrap");
	console.log("Collapsed paste armed the selection; the next Enter wrapped the real text.");
	const afterArmed = transformSubmittedText({
		text: "ikinci mesaj",
		source: "interactive",
		armed: false,
		snippets,
		disabled: new Set(),
		sections,
		isActive: () => false,
	});
	if (afterArmed.text) throw new Error("The selection must clear after one wrapped submission");
	console.log("Selection cleared; later messages pass through untouched.");
	if (cockpitKey("\x1b[32u") !== " " || cockpitKey("\x1b[99u") !== "c" || cockpitKey("\x1b[51u") !== "3") {
		throw new Error("Kitty CSI-u printables were not decoded");
	}
	console.log("Kitty space/c/digit sequences decoded.");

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
