/**
 * Prompt Cockpit — omp 19.2.1 entry.
 * Catalog, render, and input rewrite live in ./logic.ts so tests do not load host packages.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	assemblePrompt,
	BADGE_WIDGET,
	buildSections,
	createCockpitComponent,
	deferCollapsedSend,
	loadSnippets,
	transformSubmittedText,
	type Item,
} from "./logic.ts";

export {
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
	loadSnippets,
	parseSnippet,
	skillPath,
	SNIPPET_DIR,
	stickyTail,
	transformSubmittedText,
	truncate,
	visibleWidth,
} from "./logic.ts";
export type { CockpitComponent, CuratedSkill, Item, Section, Snippet, ThemeLike } from "./logic.ts";

export default function (pi: ExtensionAPI): void {
	let enabled = new Set<string>();
	let disabled = new Set<string>();
	let pendingCollapsedPaste = false;

	function isActive(item: Item): boolean {
		if (disabled.has(item.id)) return false;
		return item.sticky || enabled.has(item.id);
	}

	function activeItems(): Item[] {
		return buildSections().flatMap((section) => section.items).filter(isActive);
	}

	function reset(): void {
		enabled = new Set();
	}

	function badges(ctx: ExtensionContext): void {
		const items = activeItems();
		if (items.length === 0 || !ctx.ui.theme?.fg) {
			ctx.ui.setWidget(BADGE_WIDGET, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		ctx.ui.setWidget(
			BADGE_WIDGET,
			[items.map((item) => theme.fg("accent", `[${item.label}]`)).join(" ")],
			{ placement: "aboveEditor" },
		);
	}

	async function open(ctx: ExtensionContext): Promise<void> {
		const sections = buildSections();
		if (sections.length === 0) {
			ctx.ui.notify("No snippets or skills found", "warning");
			return;
		}
		if (ctx.hasUI === false) {
			ctx.ui.notify("Prompt cockpit needs the interactive UI", "warning");
			return;
		}

		const result = await ctx.ui.custom<{ confirmed: boolean; enabled: Set<string>; disabled: Set<string> } | null>(
			(ui, theme, _keybindings, done) => {
				const comp = createCockpitComponent({
					sections,
					initialEnabled: enabled,
					initialDisabled: disabled,
					theme,
					tui: ui,
					truncate,
					visibleWidth,
					done,
				});
				return {
					render: (width) => comp.render(width),
					handleInput: (data) => comp.handleInput(data),
				};
			},
		);

		if (!result || !result.confirmed) {
			badges(ctx);
			return;
		}

		enabled = result.enabled;
		disabled = result.disabled;
		const sectionsNow = buildSections();
		const selected = sectionsNow.flatMap((section) => section.items).filter(isActive);
		const editorText = ctx.ui.getEditorText();
		if (deferCollapsedSend(editorText, selected.length)) {
			pendingCollapsedPaste = true;
			badges(ctx);
			ctx.ui.notify("Yapıştırma korunuyor — seçim hazır; mesajı Enter ile gönder", "info");
			return;
		}

		const message = assemblePrompt(sectionsNow, isActive, editorText);
		if (!message) {
			ctx.ui.notify("Nothing selected and the editor is empty", "warning");
			return;
		}

		const sent = selected.map((item) => item.label);
		ctx.ui.setEditorText("");
		reset();
		badges(ctx);
		// sendUserMessage never expands templates. Omit deliverAs to start a turn when idle.
		pi.sendUserMessage(message, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		ctx.ui.notify(`${ctx.isIdle() ? "Sent" : "Queued"} · ${sent.join(", ")}`, "info");
	}

	pi.registerShortcut("alt+s", {
		description: "Open the prompt cockpit (snippets, skills)",
		handler: async (ctx) => {
			await open(ctx);
		},
	});

	pi.registerCommand("snippets", {
		description: "Open the prompt cockpit (snippets, skills)",
		handler: async (_args, ctx) => {
			await open(ctx);
		},
	});

	pi.registerCommand("cockpit", {
		description: "Open the prompt cockpit (snippets, skills)",
		handler: async (_args, ctx) => {
			await open(ctx);
		},
	});

	pi.on("input", (event, ctx) => {
		const armed = pendingCollapsedPaste;
		const rewritten = transformSubmittedText({
			text: event.text ?? "",
			source: event.source,
			armed,
			snippets: loadSnippets(),
			disabled,
			sections: buildSections(),
			isActive,
		});
		if (rewritten.clearSelection) {
			pendingCollapsedPaste = false;
			reset();
			badges(ctx);
		}
		return rewritten.text === undefined ? undefined : { text: rewritten.text };
	});

	pi.on("session_start", (_event, ctx) => {
		enabled = new Set();
		disabled = new Set();
		pendingCollapsedPaste = false;
		badges(ctx);
	});
}
