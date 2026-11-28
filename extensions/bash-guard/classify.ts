import { parse as shellParse } from "shell-quote";

export type Severity = "high" | "medium";

export type Risk = {
	severity: Severity;
	reasons: string[];
};

type OpToken = { op: string; [k: string]: unknown };

type Token = string | OpToken;

function isOpToken(t: Token): t is OpToken {
	return typeof t === "object" && t !== null && "op" in t;
}

function tokensToStrings(tokens: Token[]): string[] {
	return tokens.filter((t) => typeof t === "string") as string[];
}

function splitOnOps(tokens: Token[], splitOps: string[]): Token[][] {
	const out: Token[][] = [];
	let current: Token[] = [];
	for (const t of tokens) {
		if (isOpToken(t) && splitOps.includes(t.op)) {
			if (current.length) out.push(current);
			current = [];
			continue;
		}
		current.push(t);
	}
	if (current.length) out.push(current);
	return out;
}

function hasFlag(args: string[], flag: string): boolean {
	return args.includes(flag) || args.some((a) => a.startsWith(flag) && flag.length === 2 && a.startsWith("-"));
}

function anyArgStartsWith(args: string[], prefix: string): boolean {
	return args.some((a) => a.startsWith(prefix));
}

const MAX_DEPTH = 3;
const UNRESOLVED_SUBST = "unresolved command substitution";
const DEPTH_EXCEEDED = "nested command exceeds analysis depth";
const SHELLS: Record<string, true> = { bash: true, sh: true, zsh: true, dash: true, fish: true };
const INDIRECT: Record<string, true> = {
	xargs: true,
	env: true,
	nohup: true,
	exec: true,
	command: true,
	time: true,
	watch: true,
};
const FLAG_TAKES_VALUE: Record<string, Record<string, true>> = {
	xargs: { "-I": true, "-i": true, "-n": true, "-L": true, "-s": true, "-P": true, "-a": true, "-d": true, "-E": true, "--max-args": true, "--max-chars": true, "--max-procs": true, "--max-lines": true, "--arg-file": true, "--delimiter": true, "--replace": true, "--eof": true },
	env: { "-u": true, "--unset": true, "-C": true, "--chdir": true, "-S": true, "--split-string": true },
	exec: { "-a": true },
	time: { "-f": true, "-o": true, "--format": true, "--output": true },
	watch: { "-n": true, "--interval": true, "-d": true, "--differences": true },
	command: {},
	nohup: {},
};

function isAssignment(token: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function packRisk(severity: Severity, reasons: string[]): Risk | null {
	const uniq = [...new Set(reasons)];
	if (uniq.length === 0) return null;
	return { severity, reasons: uniq };
}

function absorb(state: { severity: Severity; reasons: string[] }, risk: Risk | null) {
	if (!risk) return;
	if (risk.severity === "high") state.severity = "high";
	for (const reason of risk.reasons) state.reasons.push(reason);
}

function findMatchingClose(command: string, openIndex: number): number {
	let depth = 0;
	let quote: "'" | '"' | null = null;
	for (let i = openIndex; i < command.length; i++) {
		const c = command[i];
		if (quote) {
			if (c === "\\" && quote === '"' && i + 1 < command.length) {
				i++;
				continue;
			}
			if (c === quote) quote = null;
			continue;
		}
		if (c === "\\" && i + 1 < command.length) {
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Pull statically visible `$(...)`, backticks, and process substitutions. Quoted literals are ignored. */
function scanSubstitutions(command: string): { scripts: string[]; unresolved: boolean } {
	const scripts: string[] = [];
	let unresolved = false;
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\" && i + 1 < command.length) {
			i++;
			continue;
		}
		if (quote === '"') {
			if (c === '"') {
				quote = null;
				continue;
			}
		} else if (c === "'" || c === '"') {
			quote = c;
			continue;
		}

		if (c === "$" && command[i + 1] === "(") {
			if (command[i + 2] === "(") {
				const innerClose = findMatchingClose(command, i + 2);
				if (innerClose < 0 || command[innerClose + 1] !== ")") {
					unresolved = true;
					break;
				}
				const nested = scanSubstitutions(command.slice(i + 3, innerClose));
				scripts.push(...nested.scripts);
				if (nested.unresolved) unresolved = true;
				i = innerClose + 1;
				continue;
			}
			const end = findMatchingClose(command, i + 1);
			if (end < 0) {
				unresolved = true;
				break;
			}
			scripts.push(command.slice(i + 2, end));
			i = end;
			continue;
		}

		if (c === "`") {
			let end = -1;
			for (let j = i + 1; j < command.length; j++) {
				if (command[j] === "\\" && j + 1 < command.length) {
					j++;
					continue;
				}
				if (command[j] === "`") {
					end = j;
					break;
				}
			}
			if (end < 0) {
				unresolved = true;
				break;
			}
			scripts.push(command.slice(i + 1, end));
			i = end;
			continue;
		}

		if (quote === null && (c === "<" || c === ">") && command[i + 1] === "(") {
			const end = findMatchingClose(command, i + 1);
			if (end < 0) {
				unresolved = true;
				break;
			}
			scripts.push(command.slice(i + 2, end));
			i = end;
			continue;
		}
	}

	if (quote !== null) unresolved = true;
	return { scripts, unresolved };
}

/** Unquoted newlines are command separators, same as `;`. Escaped newlines are continuations. */
function splitUnquotedNewlines(command: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			current += c;
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\" && i + 1 < command.length) {
			const next = command[i + 1];
			if (next === "\n") {
				i++;
				continue;
			}
			current += c + next;
			i++;
			continue;
		}
		if (quote === '"') {
			current += c;
			if (c === '"') quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			current += c;
			continue;
		}
		if (c === "\n") {
			parts.push(current);
			current = "";
			continue;
		}
		current += c;
	}
	parts.push(current);
	return parts.filter((part) => part.trim().length > 0);
}

function skipParenSpan(tokens: Token[], openAt: number): number {
	let depth = 0;
	for (let i = openAt; i < tokens.length; i++) {
		const t = tokens[i];
		if (isOpToken(t) && (t.op === "(" || t.op === "<(")) depth++;
		else if (isOpToken(t) && t.op === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Drop substitution spans so the outer command word is not the payload. `>(` is not redirection. */
function peelSubstitutions(tokens: Token[]): { tokens: Token[]; unresolved: boolean } {
	const out: Token[] = [];
	let unresolved = false;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		const next = tokens[i + 1];
		if (typeof t === "string" && t.endsWith("$") && isOpToken(next) && next.op === "(") {
			const end = skipParenSpan(tokens, i + 1);
			if (end < 0) {
				unresolved = true;
				break;
			}
			if (t.length > 1) out.push(t.slice(0, -1));
			i = end;
			continue;
		}
		if (isOpToken(t) && t.op === "<(") {
			const end = skipParenSpan(tokens, i);
			if (end < 0) {
				unresolved = true;
				break;
			}
			i = end;
			continue;
		}
		if (isOpToken(t) && t.op === ">" && isOpToken(next) && next.op === "(") {
			const end = skipParenSpan(tokens, i + 1);
			if (end < 0) {
				unresolved = true;
				out.push(t);
				continue;
			}
			i = end;
			continue;
		}
		out.push(t);
	}
	return { tokens: out, unresolved };
}

function gitSubcommand(rest: string[]): { sub: string | undefined; subArgs: string[] } {
	let i = 0;
	while (i < rest.length) {
		const a = rest[i];
		if (a === "--") {
			i++;
			break;
		}
		if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") {
			i += 2;
			continue;
		}
		if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) {
			i++;
			continue;
		}
		if (/^-C\S/.test(a) || /^-c\S+=/.test(a)) {
			i++;
			continue;
		}
		break;
	}
	return { sub: rest[i], subArgs: rest.slice(i + 1) };
}

function shellCPayload(rest: string[]): { present: boolean; payload?: string } {
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--") break;
		const clustered = a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("c");
		if (a === "-c" || clustered) return { present: true, payload: rest[i + 1] };
	}
	return { present: false };
}

function commandTail(wrapper: string, rest: string[]): string[] {
	const takes = FLAG_TAKES_VALUE[wrapper] ?? {};
	let i = 0;
	while (i < rest.length) {
		const a = rest[i];
		if (a === "--") {
			i++;
			break;
		}
		if (wrapper === "env" && isAssignment(a)) {
			i++;
			continue;
		}
		if (a.startsWith("-") && a !== "-") {
			if (a in takes && i + 1 < rest.length) i++;
			i++;
			continue;
		}
		break;
	}
	return rest.slice(i);
}

function analyzeParsed(tokens: Token[], depth: number): Risk | null {
	const state = { severity: "medium" as Severity, reasons: [] as string[] };
	const peeled = peelSubstitutions(tokens);
	if (peeled.unresolved) state.reasons.push(UNRESOLVED_SUBST);

	const ops = peeled.tokens.filter(isOpToken).map((t) => t.op);
	if (ops.some((op) => op === ">" || op === ">>" || op === "2>" || op === "2>>")) {
		state.reasons.push("shell output redirection (can overwrite files)");
	}
	if (ops.includes("<")) {
		state.reasons.push("shell input redirection (questionable)");
	}
	if (ops.includes("|")) {
		state.reasons.push("pipe operator (chained commands)");
	}

	for (const seg of splitOnOps(peeled.tokens, ["&&", "||", ";"])) {
		absorb(state, analyzeSegment(seg, depth));
	}
	return packRisk(state.severity, state.reasons);
}

export function analyzeSegment(seg: Token[], depth = 0): Risk | null {
	const reasons: string[] = [];
	let severity: Severity = "medium";

	const ops = seg.filter(isOpToken).map((o) => o.op);
	const args = tokensToStrings(seg);
	let start = 0;
	while (start < args.length && isAssignment(args[start])) start++;
	if (start >= args.length) return null;

	const cmd = args[start];
	const rest = args.slice(start + 1);
	// Shell redirection / pipes are handled on the whole command, but keep some segment checks too.
	if (ops.includes("|") && (args.includes("sh") || args.includes("bash") || args.includes("zsh") || args.includes("fish"))) {
		reasons.push("pipe to a shell (possible remote code execution)");
		severity = "high";
	}

	// sudo
	if (cmd === "sudo") {
		reasons.push("sudo (elevated privileges)");
		severity = "high";
	}

	// rm/rmdir/unlink
	if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink") {
		severity = "high";
		reasons.push(`${cmd} (file deletion)`);
		if (rest.some((a) => a.includes("-r") || a.includes("-R"))) reasons.push("recursive delete (-r/-R)");
		if (rest.some((a) => a.includes("-f"))) reasons.push("forced delete (-f)");
		if (ops.includes("glob")) reasons.push("glob pattern expansion (may delete many files)");
	}

	// find -delete
	if (cmd === "find" && rest.includes("-delete")) {
		severity = "high";
		reasons.push("find -delete (bulk deletion)");
	}

	// git operations (prompt on ANY git command)
	if (cmd === "git") {
		const parsedGit = gitSubcommand(rest);
		const sub = parsedGit.sub;
		const subArgs = parsedGit.subArgs;

		// Always prompt for git commands (user requested). Keep severity medium unless an explicit high-risk pattern is detected.
		reasons.push(sub ? `git ${sub} (git command)` : "git (git command)");

		if (sub === "rm") {
			severity = "high";
			reasons.push("git rm (deletes files from working tree and stages deletions)");
		}
		if (sub === "clean" && (subArgs.some((a) => a.includes("-f")) || subArgs.includes("-d") || subArgs.includes("-x"))) {
			severity = "high";
			reasons.push("git clean (can delete untracked files)");
		}
		if (sub === "reset" && subArgs.includes("--hard")) {
			severity = "high";
			reasons.push("git reset --hard (discard changes)");
		}
		if ((sub === "checkout" || sub === "restore") && (subArgs.includes(".") || subArgs.includes("--") || subArgs.includes("--source"))) {
			severity = severity === "high" ? "high" : "medium";
			reasons.push("git checkout/restore (can overwrite working tree)");
		}
		if (sub === "push" && (subArgs.includes("--force") || subArgs.includes("--force-with-lease") || subArgs.includes("-f"))) {
			severity = "high";
			reasons.push("git push --force (rewrite remote history)");
		}
		if (sub === "reflog" && subArgs.includes("expire")) {
			severity = "high";
			reasons.push("git reflog expire (can remove recovery history)");
		}
		if (sub === "gc" && subArgs.some((a) => a.startsWith("--prune"))) {
			severity = "high";
			reasons.push("git gc --prune (can permanently delete objects)");
		}
	}

	// truncate
	if (cmd === "truncate") {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("truncate (in-place size change, can erase contents)");
	}

	// dd of=
	if (cmd === "dd" && (anyArgStartsWith(rest, "of=") || rest.includes("of"))) {
		severity = "high";
		reasons.push("dd with output file/device (can overwrite data)");
	}

	// Disk / volume management (prompt aggressively; high risk)
	// Linux: mkfs.*, wipefs, parted, fdisk, gdisk/sgdisk, lsblk, cryptsetup, LVM tools, zpool
	// macOS: diskutil, hdiutil, gpt, newfs_*, asr
	if (cmd.startsWith("mkfs")) {
		severity = "high";
		reasons.push("mkfs (filesystem formatting)");
	}
	if (cmd.startsWith("newfs_")) {
		severity = "high";
		reasons.push("newfs_* (filesystem formatting)");
	}
	if (cmd === "wipefs") {
		severity = "high";
		reasons.push("wipefs (disk signature wipe)");
	}
	if (cmd === "diskutil") {
		severity = "high";
		reasons.push("diskutil (disk management command)");
		if (rest.includes("eraseDisk") || rest.includes("eraseVolume")) {
			reasons.push("diskutil erase (destructive disk operation)");
		}
	}
	if (cmd === "hdiutil") {
		severity = "high";
		reasons.push("hdiutil (disk image management command)");
	}
	if (cmd === "gpt") {
		severity = "high";
		reasons.push("gpt (partition table manipulation)");
	}
	if (cmd === "asr") {
		severity = "high";
		reasons.push("asr (Apple Software Restore; can overwrite volumes)");
	}
	if (cmd === "parted" || cmd === "fdisk" || cmd === "gdisk" || cmd === "sgdisk") {
		severity = "high";
		reasons.push(`${cmd} (disk/partition management)`);
	}
	if (cmd === "lsblk") {
		// Usually read-only, but still disk-related; prompt as requested.
		severity = severity === "high" ? "high" : "medium";
		reasons.push("lsblk (disk listing)");
	}
	if (cmd === "cryptsetup") {
		severity = "high";
		reasons.push("cryptsetup (disk encryption management)");
	}
	if (cmd === "pvcreate" || cmd === "vgcreate" || cmd === "lvcreate") {
		severity = "high";
		reasons.push(`${cmd} (LVM volume management)`);
	}
	if (cmd === "zpool") {
		severity = "high";
		reasons.push("zpool (ZFS pool management)");
	}

	// chmod/chown recursive
	if (cmd === "chmod" && (rest.includes("-R") || rest.includes("--recursive"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("chmod -R (recursive permission changes)");
	}
	if (cmd === "chown" && (rest.includes("-R") || rest.includes("--recursive"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("chown -R (recursive ownership changes)");
	}

	// mv/cp overwriting
	if (cmd === "mv" && (rest.includes("-f") || rest.includes("--force"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("mv --force/-f (can overwrite files)");
	}
	if (cmd === "cp" && (rest.includes("-f") || rest.includes("--force"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("cp --force/-f (can overwrite files)");
	}

	// sed/perl in-place
	if (cmd === "sed" && (hasFlag(rest, "-i") || rest.includes("--in-place"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("sed -i (in-place file modification)");
	}
	if (cmd === "perl" && (rest.includes("-pi") || (rest.includes("-p") && rest.includes("-i")))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("perl -pi/-i (in-place file modification)");
	}

	// kill/shutdown/systemctl
	if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
		severity = severity === "high" ? "high" : "medium";
		reasons.push(`${cmd} (process termination)`);
		if (rest.includes("-9")) {
			severity = "high";
			reasons.push("SIGKILL (-9)");
		}
	}
	if (cmd === "shutdown" || cmd === "reboot") {
		severity = "high";
		reasons.push(`${cmd} (system power operation)`);
	}
	if (cmd === "systemctl" && (rest.includes("stop") || rest.includes("disable"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("systemctl stop/disable (service disruption)");
	}

	// Remote execution patterns
	if ((cmd === "curl" || cmd === "wget") && ops.includes("|")) {
		severity = "high";
		reasons.push("curl/wget piped (possible remote code execution)");
	}

	// Infra deletes
	if (cmd === "kubectl" && rest[0] === "delete") {
		severity = "high";
		reasons.push("kubectl delete (resource deletion)");
	}
	if (cmd === "terraform" && rest[0] === "destroy") {
		severity = "high";
		reasons.push("terraform destroy (infrastructure teardown)");
	}
	if (cmd === "aws" && rest[0] === "s3" && rest[1] === "rm" && rest.includes("--recursive")) {
		severity = "high";
		reasons.push("aws s3 rm --recursive (bulk deletion)");
	}
	if (cmd === "gcloud" && rest.includes("delete")) {
		severity = "high";
		reasons.push("gcloud delete (resource deletion)");
	}

	function take(risk: Risk | null) {
		if (!risk) return;
		if (risk.severity === "high") severity = "high";
		for (const reason of risk.reasons) reasons.push(reason);
	}

	if (cmd === "eval") {
		reasons.push("eval (indirect execution)");
		if (rest.length > 0) {
			if (depth >= MAX_DEPTH) reasons.push(DEPTH_EXCEEDED);
			else take(analyzeBashCommand(rest.join(" "), depth + 1));
		}
	} else if (cmd in SHELLS) {
		const payload = shellCPayload(rest);
		if (payload.present) {
			reasons.push(`${cmd} -c (indirect execution)`);
			if (payload.payload !== undefined) {
				if (depth >= MAX_DEPTH) reasons.push(DEPTH_EXCEEDED);
				else take(analyzeBashCommand(payload.payload, depth + 1));
			}
		}
	} else if (cmd in INDIRECT) {
		reasons.push(`${cmd} (indirect execution)`);
		const tail = commandTail(cmd, rest);
		if (tail.length > 0) take(analyzeSegment(tail, depth));
	}

	const execAt = rest.findIndex((a) => a === "-exec" || a === "-execdir");
	if (cmd === "find" && execAt >= 0) {
		reasons.push("find -exec (indirect execution)");
		const after = rest.slice(execAt + 1);
		const end = after.findIndex((a) => a === ";" || a === "+" || a === "\\;");
		const execArgs = end >= 0 ? after.slice(0, end) : after;
		if (execArgs.length > 0) take(analyzeSegment(execArgs, depth));
	}

	if (reasons.length === 0) return null;
	return { severity, reasons };
}

export function analyzeBashCommand(command: string, depth = 0): Risk | null {
	if (depth > MAX_DEPTH) {
		return { severity: "medium", reasons: [DEPTH_EXCEEDED] };
	}

	const state = { severity: "medium" as Severity, reasons: [] as string[] };
	const scanned = scanSubstitutions(command);
	if (scanned.unresolved) state.reasons.push(UNRESOLVED_SUBST);
	if (depth >= MAX_DEPTH) {
		if (scanned.scripts.length > 0) state.reasons.push(DEPTH_EXCEEDED);
	} else {
		for (const script of scanned.scripts) absorb(state, analyzeBashCommand(script, depth + 1));
	}

	const lines = splitUnquotedNewlines(command);
	for (const line of lines) {
		let tokens: Token[];
		try {
			tokens = shellParse(line) as Token[];
		} catch {
			state.reasons.push("unparsed shell command (unable to analyze safely)");
			continue;
		}
		absorb(state, analyzeParsed(tokens, depth));
	}

	return packRisk(state.severity, state.reasons);
}

// Hard-block patterns for subagent (headless) mode. Criteria: unrecoverable by default AND
// unlikely to be intentional in an automated context. Fewer false positives over broad coverage —
// the interactive prompt handles the rest for main sessions.
export const HEADLESS_BLOCKED: Array<{ pattern: RegExp; reason: string }> = [
	// Recursive deletion
	{ pattern: /(?<!\bgit\s+)\brm\b[^#\n]*\s-(?:[a-zA-Z]*[rR]|-\brecursive\b)/, reason: "recursive delete (rm -r / -rf / -Rf)" },
	// Privilege escalation
	{ pattern: /\bsudo\b/, reason: "elevated privileges (sudo)" },
	// Remote code execution via pipe-to-shell
	{ pattern: /\b(curl|wget)\b[^#\n]*\|\s*(ba?sh|zsh|fish|dash|sh)\b/, reason: "pipe to shell (remote code execution)" },
	// Disk / filesystem destruction
	{ pattern: /\bmkfs/, reason: "filesystem formatting (mkfs)" },
	{ pattern: /\bnewfs_\w+/, reason: "filesystem formatting (newfs_*)" },
	{ pattern: /\bwipefs\b/, reason: "disk signature wipe" },
	{ pattern: /\bdiskutil\s+(erase|zeroDisk|secureErase|reformat)/i, reason: "destructive disk operation (diskutil)" },
	{ pattern: /\bdd\b[^#\n]*\bof=\/dev\//, reason: "raw disk write (dd of=/dev/...)" },
	{ pattern: /\b(parted|fdisk|gdisk|sgdisk)\b/, reason: "partition table management" },
	{ pattern: /\bcryptsetup\b/, reason: "disk encryption management" },
	{ pattern: /\bzpool\b/, reason: "ZFS pool management" },
	// System power
	{ pattern: /\b(shutdown|reboot|halt|poweroff)\b/, reason: "system power operation" },
	// Infrastructure teardown
	{ pattern: /\bterraform\s+destroy\b/, reason: "infrastructure teardown (terraform destroy)" },
	{ pattern: /\bkubectl\s+delete\b/, reason: "Kubernetes resource deletion" },
	{ pattern: /\baws\s+s3\s+rm\b[^#\n]*--recursive/, reason: "bulk S3 deletion (aws s3 rm --recursive)" },
	// Destructive git operations
	{ pattern: /\bgit\s+commit\b/, reason: "git commit (commits are main-session operations)" },
	{ pattern: /\bgit\s+pull\b/, reason: "git pull (pulls are main-session operations)" },
	{ pattern: /\bgit\s+push\b/, reason: "git push (pushes are main-session operations)" },
	{ pattern: /\bgit\s+reset\b[^#\n]*--hard\b/, reason: "discard all uncommitted changes (git reset --hard)" },
	{ pattern: /\bgit\s+clean\b[^#\n]*-[a-zA-Z]*f/, reason: "delete untracked files (git clean -f)" },
	{ pattern: /\bgit\s+reflog\s+expire\b/, reason: "expire reflog (removes recovery history)" },
	{ pattern: /\bgit\s+gc\b[^#\n]*--prune\b/, reason: "prune unreachable objects (git gc --prune)" },
];

// Subset of HEADLESS_BLOCKED used as the hard-block floor when bash-guard is
// disabled in an interactive (main) session. The user explicitly opts into
// autonomy here, so routine git operations (commit/pull/push) are allowed
// through; only truly catastrophic / non-recoverable patterns remain blocked.
const GIT_PUSH_FORCE: { pattern: RegExp; reason: string } = {
	pattern: /\bgit\s+push\b[^#\n]*(?:--force-with-lease|--force|(?:^|\s)-[A-Za-z]*f\b)/,
	reason: "git push --force (rewrite remote history)",
};

const GIT_GLOBAL_OPT =
	"-C(?:\\s+(?:'[^']*'|\"[^\"]*\"|\\S+)|\\S+)" +
	"|-c(?:\\s+(?:'[^']*'|\"[^\"]*\"|\\S+)|\\S+)" +
	"|--git-dir(?:=(?:'[^']*'|\"[^\"]*\"|\\S+)|\\s+(?:'[^']*'|\"[^\"]*\"|\\S+))" +
	"|--work-tree(?:=(?:'[^']*'|\"[^\"]*\"|\\S+)|\\s+(?:'[^']*'|\"[^\"]*\"|\\S+))";

function stripGitGlobals(command: string): string {
	const re = new RegExp(`(^|[;&|(\`\\n])(\\s*)git(?:\\s+(?:${GIT_GLOBAL_OPT}))+`, "g");
	return command.replace(re, "$1$2git");
}

/** Collapse quote/backslash obfuscation and git global options so floor regexes see the real command. */
export function normalizeForFloor(command: string): string {
	let s = command;
	let prev = "";
	while (s !== prev) {
		prev = s;
		s = s.replace(/''|""/g, "");
		s = s.replace(/\\([A-Za-z])/g, "$1");
	}
	s = s.replace(/[ \t\f\v]+/g, " ").trim();
	prev = "";
	while (s !== prev) {
		prev = s;
		s = stripGitGlobals(s);
	}
	return s.replace(/\s+/g, " ").trim();
}

export const MAIN_DISABLED_BLOCKED: Array<{ pattern: RegExp; reason: string }> = [
	...HEADLESS_BLOCKED.filter(({ pattern }) => {
		const src = pattern.source;
		return !(
			src.includes("git\\s+commit") ||
			src.includes("git\\s+pull") ||
			// Keep plain `git push` allowed; force-push is appended below.
			src === "\\bgit\\s+push\\b"
		);
	}),
	GIT_PUSH_FORCE,
];

export function firstPatternReason(command: string, rules: Array<{ pattern: RegExp; reason: string }>): string | null {
	const normalized = normalizeForFloor(command);
	const candidates = normalized === command ? [command] : [command, normalized];
	for (const { pattern, reason } of rules) {
		for (const candidate of candidates) {
			if (pattern.test(candidate)) return reason;
		}
	}
	return null;
}

export type CurrentAction =
	| { action: "allow" }
	| { action: "prompt"; severity: Severity; reasons: string[] }
	| { action: "block"; reason: string };

/** Interactive-enabled / interactive-disabled / subagent decisions, as of the pre-port gate. */
export function currentDecision(command: string, mode: "enabled" | "disabled" | "subagent"): CurrentAction {
	if (mode === "subagent") {
		const reason = firstPatternReason(command, HEADLESS_BLOCKED);
		return reason ? { action: "block", reason } : { action: "allow" };
	}
	if (mode === "disabled") {
		const reason = firstPatternReason(command, MAIN_DISABLED_BLOCKED);
		return reason ? { action: "block", reason } : { action: "allow" };
	}
	const risk = analyzeBashCommand(command);
	if (!risk) return { action: "allow" };
	return { action: "prompt", severity: risk.severity, reasons: risk.reasons };
}

/**
 * Print / no-UI main session. Flagged commands are blocked, never prompted and never silently allowed.
 * Safe commands (no classifier hit and no headless-floor hit) still pass.
 */
export function nonInteractiveDecision(command: string): CurrentAction {
	const floor = firstPatternReason(command, HEADLESS_BLOCKED);
	if (floor) return { action: "block", reason: floor };
	const risk = analyzeBashCommand(command);
	if (!risk) return { action: "allow" };
	return { action: "block", reason: risk.reasons.join("; ") };
}
