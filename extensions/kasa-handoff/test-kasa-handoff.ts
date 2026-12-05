import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import extension, {
	applyEntry,
	assistantText,
	deriveRecord,
	describeActivity,
	formatEntry,
	formatIntent,
	nextCandidates,
	parseClosingBlock,
	pickNext,
	projectTag,
	refineNext,
	replaceLine,
	writeEntry,
} from "./index.js";

// Handler tests must not call the live Jev API.
process.env.KASA_HANDOFF_JEV = "off";

const roots = mkdtempSync(join(tmpdir(), "kasa-handoff-"));
afterAll(() => rmSync(roots, { recursive: true, force: true }));

// Handoff files are named by local date; toISOString would be wrong near midnight.
function localDay(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function vault(): string {
	const root = mkdtempSync(join(roots, "vault-"));
	mkdirSync(join(root, "handoff"));
	return root;
}

type Context = {
	agent: { kind: "main" | "sub"; id: string; name: string; depth: number };
	cwd: string;
};
type Handler = (event: unknown, ctx: Context) => unknown;

function handlers() {
	const registered = new Map<string, Handler>();
	const api = {
		on(event: string, callback: Handler) {
			registered.set(event, callback);
		},
	} as unknown as Parameters<typeof extension>[0];
	extension(api);
	const main = { agent: { kind: "main", id: "main", name: "main", depth: 0 }, cwd: roots };
	const sub = { agent: { kind: "sub", id: "task", name: "task", depth: 1 }, cwd: roots };
	return { registered, main, sub };
}

const blockText = [
	"İş bitti.",
	"Yaptım: kasa-handoff eklentisi yazıldı",
	"Kanıt: bun test exit 0",
	"Sırada: yok",
].join("\n");

function message(text: string) {
	return { role: "assistant", content: [{ type: "text", text }] };
}

describe("closing block parsing", () => {
	test("reads labeled lines with bullets and bold", () => {
		const text = "- **Yaptım:** dosya yazıldı\n- **Kanıt:** test geçti\n- **Sırada:** yok";
		expect(parseClosingBlock(text)).toEqual({
			done: "dosya yazıldı",
			proof: "test geçti",
			next: "yok",
		});
	});

	test("last complete block wins", () => {
		const text = "Yaptım: eski\nKanıt: eski\nSırada: eski\n\nYaptım: yeni\nKanıt: yeni\nSırada: yok";
		expect(parseClosingBlock(text)?.done).toBe("yeni");
	});

	test("an incomplete block is not a closing block", () => {
		expect(parseClosingBlock("Yaptım: yarım\nKanıt: var")).toBeNull();
		expect(parseClosingBlock("Yaptım: \nKanıt: var\nSırada: yok")).toBeNull();
	});

	test("assistant text ignores non-assistant rows", () => {
		expect(assistantText({ role: "user", content: "Yaptım: x" })).toBe("");
		expect(assistantText(message(blockText))).toContain("Yaptım:");
	});
});

describe("handoff write", () => {
	test("inserts the block after the frontmatter", () => {
		const file = "---\ntitle: Devir\ndate: 2026-11-07\n---\n\n# Devir\n\nGövde.\n";
		const next = applyEntry(file, "- 20:34 [omp] Yaptım: a | Kanıt: b | Sırada: c");
		expect(next).toContain("date: 2026-11-07\n---\n\n<!-- kasa-handoff:auto:begin -->");
		expect(next).toContain("# Devir\n\nGövde.");
	});

	test("accumulates earlier lines and leaves the rest intact", () => {
		const first = applyEntry("---\ntitle: D\n---\n\n# D\n", "- 20:00 [omp] Yaptım: a | Kanıt: b | Sırada: c");
		const second = applyEntry(first, "- 20:05 [omp] Yaptım: d | Kanıt: e | Sırada: yok");
		expect(second).toContain("Yaptım: a");
		expect(second).toContain("Yaptım: d");
		expect(second).toContain("# D");
	});

	test("an unchanged entry is a no-op", () => {
		const entry = formatEntry({ done: "a", proof: "b", next: "c" }, new Date(2026, 10, 7, 8, 3), "omp");
		const once = applyEntry("# D\n", entry);
		expect(applyEntry(once, entry)).toBe(once);
	});

	test("writes today's file under the vault and refuses a missing vault", () => {
		const root = vault();
		const now = new Date(2026, 10, 7, 20, 34);
		expect(writeEntry(root, { done: "a", proof: "b", next: "yok" }, now, "omp")).toBe(true);
		const path = join(root, "handoff", "2026-11-07.md");
		const text = readFileSync(path, "utf8");
		expect(text.startsWith("---\ntitle: Devir — 2026-11-07\n")).toBe(true);
		expect(text).toContain("[omp] Yaptım: a | Kanıt: b | Sırada: yok");
		expect(writeEntry(join(root, "missing"), { done: "a", proof: "b", next: "c" }, now, "omp")).toBe(false);
	});
});

describe("derived record", () => {
	const none = { files: [], commands: 0, tools: 0 };

	test("first sentence is the result, activity is the proof, nothing pending is yok", () => {
		const text = "**Eklenti artık kapanış satırı istemiyor.** Testler geçti.\n\n- index.ts değişti";
		expect(deriveRecord(text, { files: ["extensions/kasa-handoff/index.ts"], commands: 2, tools: 3 })).toEqual({
			done: "Eklenti artık kapanış satırı istemiyor.",
			proof: "dosya: extensions/kasa-handoff/index.ts",
			next: "yok",
		});
	});

	test("a closing request to the user becomes the next step", () => {
		const record = deriveRecord("Taslak hazır.\nDiff'e bakıp onaylarsan birleştiririm.", none);
		expect(record?.next).toBe("Diff'e bakıp onaylarsan birleştiririm.");
		expect(deriveRecord("Taslak hazır. Hangisini seçelim?", none)?.next).toBe("Hangisini seçelim?");
		expect(deriveRecord("Taslak hazır. Senden bir şey gerekmiyor.", none)?.next).toBe("yok");
	});

	test("labeled lines still win when the reply has them", () => {
		expect(deriveRecord(blockText, none)).toEqual({ done: "kasa-handoff eklentisi yazıldı", proof: "bun test exit 0", next: "yok" });
	});

	test("code fences and empty replies are skipped", () => {
		expect(deriveRecord("```\nrm -rf x\n```\nTemizlik bitti.", none)?.done).toBe("Temizlik bitti.");
		expect(deriveRecord("   ", none)).toBeNull();
	});

	test("activity text stays short", () => {
		const files = ["a", "b", "c", "d", "e", "f"];
		expect(describeActivity({ files, commands: 0, tools: 6 })).toBe("dosya: c, d, e, f (+2)");
		expect(describeActivity({ files: [], commands: 0, tools: 2 })).toBe("kanıt yok");
		expect(describeActivity(none)).toBe("kanıt yok");
	});

	test("internal addresses and command counts are not proof", () => {
		const files = ["proc://Sonnet-03-2/kill", "local://plan.md", "agent://Sol-review"];
		expect(describeActivity({ files, commands: 12, tools: 20 })).toBe("kanıt yok");
		expect(describeActivity({ files: [...files, "Kasa/README.md"], commands: 3, tools: 4 })).toBe("dosya: Kasa/README.md");
		expect(describeActivity({ files, commands: 1, tools: 1, changes: 1 })).toBe("`commit/pano değişikliği: 1`");
	});
});

describe("jev next step", () => {
	const reply =
		"Haklısın, o form kötüydü. Sorun Jev'de değil, kapanış notunu yazan adımda. " +
		"Sıradaki adım: Pi'de kapanış adımı sıradaki adım ve kanıt yolu olmadan devir satırı yazmasın. " +
		"Sınavlara dokunmadan bunu yazmamı ister misin?";
	const candidates = nextCandidates(reply);
	const nextKey = Object.keys(candidates).find((key) => candidates[key].startsWith("Sıradaki adım"))!;

	test("closing sentences become named options", () => {
		expect(Object.values(candidates)).toContain("Sınavlara dokunmadan bunu yazmamı ister misin?");
		expect(nextKey).toBeDefined();
	});

	test("truth table: yes takes the sentence, no is yok, unsure keeps the first line", () => {
		expect(pickNext({ namesNextAction: 0.9, choice: nextKey }, candidates, "eski")).toBe(candidates[nextKey]);
		expect(pickNext({ namesNextAction: 0.1, choice: nextKey }, candidates, "eski")).toBe("yok");
		expect(pickNext({ namesNextAction: 0.5, choice: nextKey }, candidates, "eski")).toBe("eski");
		expect(pickNext({ namesNextAction: 0.9, choice: "olmayan_secenek" }, candidates, "eski")).toBe("eski");
	});

	test("a failed call is an error, not a no", async () => {
		const failing: typeof fetch = Object.assign(async () => new Response("down", { status: 503 }), { preconnect: fetch.preconnect });
		await expect(refineNext(reply, "eski", { key: "k", fetcher: failing })).rejects.toThrow("503");
		expect(await refineNext(reply, "eski", { key: null })).toBeNull();
	});

	test("the answer rewrites the same handoff line in place", async () => {
		const answer = { answers: { names_next_action: { noul: 0.92 }, next_action: { choice: nextKey } } };
		const ok: typeof fetch = Object.assign(async () => Response.json(answer), { preconnect: fetch.preconnect });
		const next = await refineNext(reply, "Sınavlara dokunmadan bunu yazmamı ister misin?", { key: "k", fetcher: ok });
		expect(next).toBe(candidates[nextKey]);
		const root = vault();
		const now = new Date();
		const record = { done: "Haklısın, o form kötüydü.", proof: "kanıt yok", next: "Sınavlara dokunmadan bunu yazmamı ister misin?" };
		const line = formatEntry(record, now, "omp", "dev");
		writeEntry(root, record, now, "omp", "dev");
		expect(replaceLine(root, line, formatEntry({ ...record, next: next ?? "" }, now, "omp", "dev"), now)).toBe(true);
		const text = readFileSync(join(root, "handoff", `${localDay()}.md`), "utf8");
		expect(text).toContain(`Sırada: ${candidates[nextKey]}`);
		expect(text).not.toContain("ister misin?");
	});
});

describe("session stop handler", () => {
	const today = (root: string) => join(root, "handoff", `${localDay()}.md`);
	const withRoot = (run: (root: string) => void) => {
		const root = vault();
		process.env.KASA_ROOT = root;
		try {
			run(root);
		} finally {
			delete process.env.KASA_ROOT;
		}
	};

	test("scratch prompts and closing records do not enter a separate vault", () => {
		withRoot((root) => {
			const oldTmp = process.env.TMPDIR;
			const scratch = join(roots, "scratch");
			mkdirSync(scratch, { recursive: true });
			process.env.TMPDIR = scratch;
			try {
				const { registered, main } = handlers();
				const ctx = { ...main, cwd: scratch };
				registered.get("input")?.({ text: "probe-only-intent", source: "interactive" }, ctx);
				registered.get("tool_call")?.({ toolName: "bash", input: { command: "echo probe" } }, ctx);
				registered.get("session_stop")?.({ last_assistant_message: message("Probe completed.") }, ctx);
				expect(() => readFileSync(today(root), "utf8")).toThrow();
			} finally {
				if (oldTmp === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = oldTmp;
			}
		});
	});

	test("a tool run writes a derived record and never blocks or continues", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			registered.get("tool_call")?.({ toolName: "edit", input: { path: "AGENTS.md" } }, main);
			registered.get("tool_call")?.({ toolName: "bash", input: { command: "bun test" } }, main);
			registered.get("turn_end")?.({ toolResults: [{}, {}] }, main);
			const result = registered.get("session_stop")?.(
				{ last_assistant_message: message("Kural güncellendi. Testler geçti."), stop_hook_active: false },
				main,
			);
			expect(result).toBeUndefined();
			const text = readFileSync(today(root), "utf8");
			expect(text).toContain("Yaptım: Kural güncellendi. | Kanıt: dosya: AGENTS.md | Sırada: yok");
		});
	});

	test("a labeled block is still recorded as written", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			expect(
				registered.get("session_stop")?.({ last_assistant_message: message(blockText), stop_hook_active: false }, main),
			).toBeUndefined();
			expect(readFileSync(today(root), "utf8")).toContain("Yaptım: kasa-handoff eklentisi yazıldı");
		});
	});

	test("an ownerless next step is recorded, not sent back", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			registered.get("turn_end")?.({ toolResults: [{}] }, main);
			const result = registered.get("session_stop")?.(
				{ last_assistant_message: message("Yaptım: x\nKanıt: y\nSırada: Karar sende: hangisi"), stop_hook_active: false },
				main,
			);
			expect(result).toBeUndefined();
			expect(readFileSync(today(root), "utf8")).toContain("Sırada: Karar sende: hangisi");
		});
	});

	test("a chat run without tools writes nothing", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			registered.get("turn_end")?.({ toolResults: [] }, main);
			registered.get("session_stop")?.({ last_assistant_message: message("Sadece düz yazı."), stop_hook_active: false }, main);
			expect(() => readFileSync(today(root), "utf8")).toThrow();
		});
	});

	test("a new prompt clears the previous run's activity", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			registered.get("input")?.({ text: "ilk", source: "interactive" }, main);
			registered.get("tool_call")?.({ toolName: "write", input: { path: "eski.md" } }, main);
			registered.get("input")?.({ text: "ikinci", source: "interactive" }, main);
			registered.get("tool_call")?.({ toolName: "write", input: { path: "yeni.md" } }, main);
			registered.get("session_stop")?.({ last_assistant_message: message("Yeni dosya yazıldı."), stop_hook_active: false }, main);
			const text = readFileSync(today(root), "utf8");
			expect(text).toContain("Kanıt: dosya: yeni.md");
			expect(text).not.toContain("eski.md");
		});
	});

	test("subagents never write or continue", () => {
		withRoot((root) => {
			const { registered, sub } = handlers();
			registered.get("tool_call")?.({ toolName: "edit", input: { path: "x" } }, sub);
			registered.get("turn_end")?.({ toolResults: [{}] }, sub);
			expect(
				registered.get("session_stop")?.({ last_assistant_message: message(blockText), stop_hook_active: false }, sub),
			).toBeUndefined();
			expect(() => readFileSync(today(root), "utf8")).toThrow();
		});
	});
	test("session stop records the repo name from cwd", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			const ctx = { ...main, cwd: join(homedir(), "dev", "duolingo") };
			// A read-only command no longer earns a line; a commit does.
			registered.get("tool_call")?.({ toolName: "bash", input: { command: "git commit -m x" } }, ctx);
			registered.get("session_stop")?.({ last_assistant_message: message("Ders bitti.") }, ctx);
			expect(readFileSync(today(root), "utf8")).toContain("[omp] [duolingo] Yaptım: Ders bitti.");
		});
	});

	test("a run that only read writes no closing line", () => {
		withRoot((root) => {
			const { registered, main } = handlers();
			registered.get("tool_call")?.({ toolName: "bash", input: { command: "grep -r foo ." } }, main);
			registered.get("session_stop")?.({ last_assistant_message: message("Cevap: cevap burada.") }, main);
			expect(() => readFileSync(today(root), "utf8")).toThrow();
		});
	});
});

describe("accumulation and intent", () => {
	const stamp = new Date(2026, 10, 9, 10, 0);
	const close = (tag: string) => formatEntry({ done: tag, proof: "p", next: "n" }, stamp, "omp");

	test("earlier lines stay, newest first", () => {
		const once = applyEntry("---\ntitle: D\n---\n", close("bir"));
		const twice = applyEntry(once, close("iki"));
		expect(twice.indexOf("Yaptım: iki")).toBeLessThan(twice.indexOf("Yaptım: bir"));
	});

	test("block stays within the byte budget and keeps the newest line", () => {
		let text = "---\ntitle: D\n---\n";
		const long = "x".repeat(230);
		for (let i = 0; i < 12; i++) text = applyEntry(text, close(`${i}-${long}`));
		const block = /<!-- kasa-handoff:auto:begin -->\n([\s\S]*?)\n<!-- kasa-handoff:auto:end -->/.exec(text)?.[1] ?? "";
		expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1000);
		expect(block).toContain("Yaptım: 11-");
	});

	test("only the two newest intents stay and they outlive old closings", () => {
		let text = "---\ntitle: D\n---\n";
		text = applyEntry(text, formatIntent("birinci istek", stamp, "omp"));
		text = applyEntry(text, formatIntent("ikinci istek", stamp, "omp"));
		text = applyEntry(text, formatIntent("üçüncü istek", stamp, "omp"));
		for (let i = 0; i < 12; i++) text = applyEntry(text, close(`${i}-${"y".repeat(230)}`));
		expect(text).not.toContain("birinci istek");
		expect(text).toContain("ikinci istek");
		expect(text).toContain("üçüncü istek");
	});

	test("intent clips to one line", () => {
		const line = formatIntent(`a\n\nb ${"z".repeat(500)}`, stamp, "omp");
		expect(line.includes("\n")).toBe(false);
		expect(line.length).toBeLessThan(220);
	});

	test("input handler saves only the first plain prompt of a session", () => {
		const { registered, main } = handlers();
		const root = vault();
		process.env.KASA_ROOT = root;
		try {
			const input = registered.get("input");
			input?.({ text: "/model", source: "interactive" }, main);
			input?.({ text: "ilk gerçek istek", source: "interactive" }, main);
			input?.({ text: "ikinci mesaj", source: "interactive" }, main);
			const file = readFileSync(join(root, "handoff", `${localDay()}.md`), "utf8");
			expect(file).toContain('Niyet: "ilk gerçek istek"');
			expect(file).not.toContain("ikinci mesaj");
			registered.get("session_start")?.({}, main);
			input?.({ text: "yeni oturum istegi", source: "interactive" }, main);
			expect(readFileSync(join(root, "handoff", `${localDay()}.md`), "utf8")).toContain("yeni oturum istegi");
		} finally {
			delete process.env.KASA_ROOT;
		}
	});

	test("subagent input is ignored", () => {
		const { registered, sub } = handlers();
		const root = vault();
		process.env.KASA_ROOT = root;
		try {
			registered.get("input")?.({ text: "alt ajan", source: "interactive" }, sub);
			expect(() => readFileSync(join(root, "handoff", `${localDay()}.md`), "utf8")).toThrow();
		} finally {
			delete process.env.KASA_ROOT;
		}
	});

	test("worst-case Turkish text keeps the newest closing and an intent inside 1000 bytes", () => {
		const long = "ş".repeat(240);
		const closing = formatEntry({ done: long, proof: long, next: long }, stamp, "omp");
		const intent = formatIntent("ş".repeat(400), stamp, "omp");
		expect(Buffer.byteLength(closing)).toBeLessThanOrEqual(450);
		expect(Buffer.byteLength(intent)).toBeLessThanOrEqual(360);
		let text = applyEntry("---\ntitle: D\n---\n", intent);
		text = applyEntry(text, closing);
		text = applyEntry(text, intent.replace("10:00", "10:01"));
		text = applyEntry(text, closing.replace("10:00", "10:02"));
		const block = /<!-- kasa-handoff:auto:begin -->\n([\s\S]*?)\n<!-- kasa-handoff:auto:end -->/.exec(text)?.[1] ?? "";
		expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1000);
		expect(block).toContain("10:02");
		expect(block).toContain("Niyet:");
	});

	test("long Yaptım and Kanıt shrink before Sırada", () => {
		const next = "varsayılan: 1 numaraya evet dersen önce BOARD kaydını okurum. Sonra açık iş listesini test ile eklerim.";
		const long = "ş".repeat(240);
		const closing = formatEntry({ done: long, proof: long, next }, stamp, "omp");
		expect(closing.endsWith(`| Sırada: ${next}`)).toBe(true);
		expect(closing).toContain("Yaptım: ş");
		expect(closing).toContain("Kanıt: ş");
		expect(Buffer.byteLength(closing)).toBeLessThanOrEqual(450);
	});
	test("a dev repo name is written beside the agent tag", () => {
		const line = formatEntry({ done: "a", proof: "b", next: "yok" }, stamp, "omp", "duolingo");
		expect(line).toContain("[omp] [duolingo] Yaptım: a | Kanıt: b | Sırada: yok");
		expect(line).not.toContain("[omp] Yaptım:");
		expect(formatIntent("ilk", stamp, "omp", "mutlu-kokpit")).toContain('[omp] [mutlu-kokpit] Niyet: "ilk"');
		expect(projectTag(join(homedir(), "dev", "duolingo", "lessons"))).toBe("duolingo");
		expect(projectTag(join(homedir(), "dev"))).toBe("dev");
		expect(projectTag(homedir())).toBe("home");
		expect(projectTag(join(homedir(), "dev"))).not.toBe("başka proje");
	});
	test("a project tag does not push the entry past 450 bytes", () => {
		const long = "ş".repeat(240);
		const line = formatEntry({ done: long, proof: long, next: long }, stamp, "omp", "semihmutsuzpages");
		expect(line).toContain("[semihmutsuzpages]");
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(450);
	});
});

describe("concurrent writers", () => {
	test("eight processes closing a turn together keep every line", async () => {
		const root = vault();
		const script = join(roots, "writer.ts");
		await Bun.write(
			script,
			`import { writeLine } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const [root, minute] = process.argv.slice(2);
writeLine(root, \`- 10:\${minute} [omp] Yaptım: m\${minute} | Kanıt: k | Sırada: s\`, new Date(2026, 10, 9, 10, Number(minute)));`,
		);
		const minutes = ["10", "11", "12", "13", "14", "15", "16", "17"];
		await Promise.all(minutes.map((m) => Bun.spawn(["bun", script, root, m]).exited));
		const text = readFileSync(join(root, "handoff", "2026-11-09.md"), "utf8");
		for (const m of minutes) expect(text).toContain(`Yaptım: m${m} `);
	});
});
