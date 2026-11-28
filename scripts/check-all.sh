#!/usr/bin/env bash
# One command for every omp-config check. Exit 1 when any of them fails.
# Runs: bun tests of each extension, the AGENTS neutrality test, and the real-omp load check.
# Add --no-load to skip the load check (it makes one tiny model call).
set -u
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root" || exit 2
fail=0
run() {
	local name="$1"; shift
	if out="$("$@" 2>&1)"; then
		printf 'PASS  %s\n' "$name"
	else
		printf 'FAIL  %s\n' "$name"
		printf '%s\n' "$out" | tail -8 | sed 's/^/      /'
		fail=1
	fi
}
for f in extensions/test-*.ts extensions/*/*.test.ts; do
	[ -f "$f" ] && run "$f" bun test "./$f"
done
run tests/test_agents_neutrality.py python3 tests/test_agents_neutrality.py
[ "${1:-}" = "--no-load" ] || run "omp loads every extension" scripts/check-extensions-load.sh
exit "$fail"
