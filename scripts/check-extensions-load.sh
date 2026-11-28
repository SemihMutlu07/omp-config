#!/usr/bin/env bash
# Fails (exit 1) when omp cannot load one of its extensions.
# Why: on 2026-11-29 omp 19.2.1 had silently stopped loading prompt-snippets (Alt+S)
# and bash-guard because `pi-tui` was removed; nothing noticed for weeks.
# Usage: scripts/check-extensions-load.sh   (headless run, uses one tiny model call)
set -u
out="$(cd /tmp && timeout 90 omp -p --no-session --model "${OMP_CHECK_MODEL:-xai-oauth/grok-4.7}" "reply ok" 2>&1)"
status=$?
failed="$(printf '%s\n' "$out" | grep -E 'Failed to load extension' || true)"
if [ -n "$failed" ]; then
	echo "FAIL: omp could not load these extensions:"
	printf '%s\n' "$failed" | sed -E 's/^Failed to load extension ([^:]+):.*/  \1/'
	exit 1
fi
if [ "$status" -ne 0 ]; then
	echo "FAIL: omp exited $status (no extension error seen):"
	printf '%s\n' "$out" | tail -5
	exit 1
fi
echo "OK: all omp extensions loaded"
