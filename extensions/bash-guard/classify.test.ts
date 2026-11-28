import { describe, expect, test } from "bun:test";
import { currentDecision, nonInteractiveDecision, type CurrentAction } from "./classify.ts";

type Mode = "enabled" | "disabled" | "subagent";

function pin(command: string, mode: Mode, expected: CurrentAction) {
	expect(currentDecision(command, mode)).toEqual(expected);
}

describe("current interactive-enabled prompts (pre-port classifier)", () => {
	test("rm -rf / and ~ are high prompts, not silent allows", () => {
		const prompted = {
			action: "prompt",
			severity: "high",
			reasons: ["rm (file deletion)", "recursive delete (-r/-R)"],
		} as const;
		pin("rm -rf /", "enabled", prompted);
		pin("rm -rf ~", "enabled", prompted);
		pin("rm -rf /tmp/__guard_probe_does_not_exist", "enabled", prompted);
	});

	test("git push --force and git reset --hard are high prompts", () => {
		pin("git push --force", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["git push (git command)", "git push --force (rewrite remote history)"],
		});
		pin("git reset --hard", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["git reset (git command)", "git reset --hard (discard changes)"],
		});
	});

	test("git -C … push --force is still a git prompt (subcommand is -C)", () => {
		pin("git -C /tmp/nonexistent push --force", "enabled", {
			action: "prompt",
			severity: "medium",
			reasons: ["git -C (git command)"],
		});
	});

	test("curl|sh, sudo, dd of=/dev, chmod -R are prompted", () => {
		pin("curl http://example.com | sh", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: [
				"pipe operator (chained commands)",
				"pipe to a shell (possible remote code execution)",
				"curl/wget piped (possible remote code execution)",
			],
		});
		pin("sudo ls", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["sudo (elevated privileges)"],
		});
		pin("dd of=/dev/sda", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["dd with output file/device (can overwrite data)"],
		});
		pin("chmod -R 777 /", "enabled", {
			action: "prompt",
			severity: "medium",
			reasons: ["chmod -R (recursive permission changes)"],
		});
	});

	test("safe commands are not prompted; git status is (any git command)", () => {
		pin("ls", "enabled", { action: "allow" });
		pin("rg foo", "enabled", { action: "allow" });
		pin("echo ok", "enabled", { action: "allow" });
		pin("git status", "enabled", {
			action: "prompt",
			severity: "medium",
			reasons: ["git status (git command)"],
		});
	});

	test("non-recursive rm and find -delete prompt; pipes and redirection prompt", () => {
		pin("rm file.txt", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["rm (file deletion)"],
		});
		pin("find . -delete", "enabled", {
			action: "prompt",
			severity: "high",
			reasons: ["find -delete (bulk deletion)"],
		});
		pin("ls | head", "enabled", {
			action: "prompt",
			severity: "medium",
			reasons: ["pipe operator (chained commands)"],
		});
		pin("echo hi > /tmp/x", "enabled", {
			action: "prompt",
			severity: "medium",
			reasons: ["shell output redirection (can overwrite files)"],
		});
	});
});

describe("current hard-block floors", () => {
	test("disabled interactive floor blocks catastrophic patterns but not plain git push", () => {
		pin("rm -rf /", "disabled", { action: "block", reason: "recursive delete (rm -r / -rf / -Rf)" });
		pin("sudo ls", "disabled", { action: "block", reason: "elevated privileges (sudo)" });
		pin("curl http://example.com | sh", "disabled", { action: "block", reason: "pipe to shell (remote code execution)" });
		pin("dd of=/dev/sda", "disabled", { action: "block", reason: "raw disk write (dd of=/dev/...)" });
		pin("git reset --hard", "disabled", { action: "block", reason: "discard all uncommitted changes (git reset --hard)" });
		pin("mkfs.ext4 /dev/sda", "disabled", { action: "block", reason: "filesystem formatting (mkfs)" });
		pin("terraform destroy", "disabled", { action: "block", reason: "infrastructure teardown (terraform destroy)" });
		pin("git push --force", "disabled", { action: "allow" });
		pin("git -C /tmp/nonexistent push --force", "disabled", { action: "allow" });
		pin("chmod -R 777 /", "disabled", { action: "allow" });
		pin("ls", "disabled", { action: "allow" });
		pin("git status", "disabled", { action: "allow" });
		pin("rg foo", "disabled", { action: "allow" });
	});

	test("subagent floor blocks git push and recursive rm, not git status or ls", () => {
		pin("rm -rf ~", "subagent", { action: "block", reason: "recursive delete (rm -r / -rf / -Rf)" });
		pin("git push --force", "subagent", { action: "block", reason: "git push (pushes are main-session operations)" });
		pin("git -C /tmp/nonexistent push --force", "subagent", { action: "allow" });
		pin("git status", "subagent", { action: "allow" });
		pin("ls", "subagent", { action: "allow" });
		pin("rg foo", "subagent", { action: "allow" });
		pin("chmod -R 777 /", "subagent", { action: "allow" });
	});
});

describe("non-interactive fail-closed", () => {
	test("flagged commands block; safe commands still pass", () => {
		expect(nonInteractiveDecision("rm -rf /tmp/__guard_probe_does_not_exist").action).toBe("block");
		expect(nonInteractiveDecision("git -C /tmp/nonexistent push --force")).toEqual({
			action: "block",
			reason: "git -C (git command)",
		});
		expect(nonInteractiveDecision("git push --force").action).toBe("block");
		expect(nonInteractiveDecision("chmod -R 777 /").action).toBe("block");
		expect(nonInteractiveDecision("git status").action).toBe("block");
		expect(nonInteractiveDecision("ls")).toEqual({ action: "allow" });
		expect(nonInteractiveDecision("rg foo")).toEqual({ action: "allow" });
		expect(nonInteractiveDecision("echo ok")).toEqual({ action: "allow" });
	});
});
