import { describe, expect, test } from "bun:test";
import extension, {
	countOpenTodos,
	decideContinue,
	guardEnabled,
	isDerivableQuestion,
	isLegitDecision,
	lastAssistantText,
	userSaidStop,
	type GuardInput,
} from "./continue-guard.js";

function input(over: Partial<GuardInput> = {}): GuardInput {
	return {
		enabled: true,
		continuesUsed: 0,
		userSaidStop: false,
		limitWait: false,
		askPending: false,
		openTodos: 0,
		lastAssistantText: "Sıradaki adım dosyada.",
		hadToolWork: false,
		...over,
	};
}

describe("stop commands", () => {
	test("a stop command is a stop", () => {
		expect(userSaidStop("dur")).toBe(true);
		expect(userSaidStop("stop now")).toBe(true);
		expect(userSaidStop("durduralım bu son ders olsun")).toBe(true);
	});

	test("a complaint about stopping is not a stop command", () => {
		expect(userSaidStop("neden durdun")).toBe(false);
		expect(userSaidStop("why on earth did you stop?")).toBe(false);
		expect(userSaidStop("devam")).toBe(false);
	});
});

describe("decideContinue", () => {
	test("stops when the user said stop, even with open todos", () => {
		expect(decideContinue(input({ userSaidStop: true, openTodos: 4 })).reason).toBe("user-stop");
	});

	test("stops on a legitimate decision, even with open todos", () => {
		const text = "Karar senin, tek soru: Super 4 hafta ücretsiz denemeyi başlatayım mı?";
		expect(isLegitDecision(text)).toBe(true);
		expect(decideContinue(input({ lastAssistantText: text, openTodos: 2 })).reason).toBe("legit-decision");
	});

	test("stops on a limit wait, even if the text also asks to continue", () => {
		const text = "Rate limit. Should I continue?";
		expect(decideContinue(input({ lastAssistantText: text, limitWait: true })).reason).toBe("limit-wait");
	});

	test("stops while an ask is pending", () => {
		expect(decideContinue(input({ askPending: true, openTodos: 2 })).reason).toBe("ask-pending");
	});

	test("continues when todos are open and the close is not a question", () => {
		const decision = decideContinue(input({ openTodos: 3, lastAssistantText: "Kalan iş duruyor." }));
		expect(decision).toEqual({ action: "continue", reason: "open-todos", message: "devam: 3 açık iş var" });
	});

	test("continues on a derivable stall question", () => {
		const text = "Dosya duruyor.\nDevam edeyim mi?";
		expect(isDerivableQuestion(text)).toBe(true);
		expect(decideContinue(input({ lastAssistantText: text }))).toEqual({
			action: "continue",
			reason: "derivable-question",
			message: "devam: 1 açık iş var",
		});
	});

	test("does not treat a tactic menu as derivable", () => {
		const text = "İki yol var. Hangisi?";
		expect(isDerivableQuestion(text)).toBe(false);
		expect(decideContinue(input({ lastAssistantText: text, openTodos: 1 })).reason).toBe("unknown-question");
	});

	test("stops after two auto-continues", () => {
		expect(decideContinue(input({ continuesUsed: 2, openTodos: 1 })).reason).toBe("cap");
	});

	test("stops when the kill switch is off", () => {
		expect(decideContinue(input({ enabled: false, openTodos: 1 })).reason).toBe("disabled");
	});

	test("is disabled by default and requires explicit opt-in", () => {
		expect(guardEnabled({})).toBe(false);
		expect(guardEnabled({ OMP_CONTINUE_GUARD: "0" })).toBe(false);
		expect(guardEnabled({ OMP_CONTINUE_GUARD: "1" })).toBe(true);
	});

	test("does not trigger on Sırada: handoff labels", () => {
		expect(decideContinue(input({ lastAssistantText: "Bitti. Sırada: istersen yarın bakalım." })).reason).toBe("settled");
	});

	test("continues on a named next step", () => {
		const text = "Sıradaki tek adım: practice oturumunu doğruluyorum, sonra döngü.";
		expect(decideContinue(input({ lastAssistantText: text })).reason).toBe("unfinished");
	});

	test("stops when the agent claimed nothing is left", () => {
		expect(decideContinue(input({ lastAssistantText: "Kanıt tamam. Sırada: yok" })).reason).toBe("settled");
	});

	test("continues on a dot stop after tool work", () => {
		expect(decideContinue(input({ lastAssistantText: ".", hadToolWork: true })).reason).toBe("empty-stop");
	});

	test("does not continue on a dot stop with no tool work", () => {
		expect(decideContinue(input({ lastAssistantText: ".", hadToolWork: false })).reason).toBe("settled");
	});
});

describe("todo count", () => {
	test("counts pending and in_progress only", () => {
		expect(
			countOpenTodos([
				{ tasks: [{ status: "pending" }, { status: "in_progress" }, { status: "completed" }] },
			]),
		).toBe(2);
	});
});

describe("extension hook", () => {
	test("stays silent by default when OMP_CONTINUE_GUARD is unset", () => {
		const prev = process.env.OMP_CONTINUE_GUARD;
		delete process.env.OMP_CONTINUE_GUARD;
		try {
			const sent: unknown[] = [];
			const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
			extension({
				on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
					handlers.set(event, handler);
				},
				sendUserMessage(content: unknown, options: unknown) {
					sent.push({ content, options });
				},
			} as never);

			const ctx = { agent: { kind: "main" }, hasPendingMessages: () => false };
			handlers.get("tool_call")?.({ toolName: "bash" }, ctx);
			handlers.get("tool_result")?.(
				{ toolName: "todo", isError: false, details: { phases: [{ tasks: [{ status: "pending" }] }] } },
				ctx,
			);
			const result = handlers.get("session_stop")?.(
				{ stop_hook_active: false, last_assistant_message: { content: "Kalan iş duruyor." } },
				ctx,
			);
			expect(result).toBeUndefined();
			expect(sent).toEqual([]);
		} finally {
			if (prev === undefined) delete process.env.OMP_CONTINUE_GUARD;
			else process.env.OMP_CONTINUE_GUARD = prev;
		}
	});

	test("queues one agent-attributed follow-up only when opted in", () => {
		const prev = process.env.OMP_CONTINUE_GUARD;
		process.env.OMP_CONTINUE_GUARD = "1";
		try {
			const sent: unknown[] = [];
			const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
			extension({
				on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
					handlers.set(event, handler);
				},
				sendUserMessage(content: unknown, options: unknown) {
					sent.push({ content, options });
				},
			} as never);

			const ctx = { agent: { kind: "main" }, hasPendingMessages: () => false };
			handlers.get("tool_call")?.({ toolName: "bash" }, ctx);
			handlers.get("tool_result")?.(
				{ toolName: "todo", isError: false, details: { phases: [{ tasks: [{ status: "pending" }] }] } },
				ctx,
			);
			const result = handlers.get("session_stop")?.(
				{ stop_hook_active: false, last_assistant_message: { content: "Kalan iş duruyor." } },
				ctx,
			);
			expect(result).toBeUndefined();
			expect(sent).toEqual([
				{
					content: "devam: 1 açık iş var",
					options: { deliverAs: "followUp", attribution: "agent" },
				},
			]);
		} finally {
			if (prev === undefined) delete process.env.OMP_CONTINUE_GUARD;
			else process.env.OMP_CONTINUE_GUARD = prev;
		}
	});

	test("does not queue when the user said stop", () => {
		const sent: unknown[] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		extension({
			on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
				handlers.set(event, handler);
			},
			sendUserMessage(content: unknown) {
				sent.push(content);
			},
		} as never);
		const ctx = { agent: { kind: "main" }, hasPendingMessages: () => false };
		handlers.get("input")?.({ text: "dur", source: "interactive" }, ctx);
		handlers.get("session_stop")?.(
			{ stop_hook_active: false, last_assistant_message: { content: [{ type: "text", text: "." }] } },
			ctx,
		);
		expect(sent).toEqual([]);
		expect(lastAssistantText({ last_assistant_message: { content: [{ type: "text", text: "." }] } })).toBe(".");
	});
});

describe("narrative verbs in a finished summary", () => {
	const finished = [
		"Özet: testi doğruluyorum diye üç kez baktım, hepsi geçti. Bitti.",
		"Rapor yazacağım diye söz vermiştim, yazdım ve kaydettim.",
		"Başlangıçta başlıyorum demiştim; şimdi iş bitti, diff hazır.",
	];
	for (const text of finished) {
		test(`does not continue: ${text.slice(0, 30)}`, () => {
			expect(decideContinue(input({ lastAssistantText: text })).action).toBe("stop");
		});
	}

	test("a named next step still continues", () => {
		expect(decideContinue(input({ lastAssistantText: "Kaldığım yer: dosyayı henüz kaydetmedim." })).action).toBe("continue");
	});

	test("waiting for the user's chat answer stops even with an open todo", () => {
		expect(decideContinue(input({ openTodos: 1, lastAssistantText: "Cevabını bekliyorum." })).action).toBe("stop");
	});

	test("Tamamlandı as a standalone claim counts as done", () => {
		expect(decideContinue(input({ lastAssistantText: "Tamamlandı." })).action).toBe("stop");
	});
});
