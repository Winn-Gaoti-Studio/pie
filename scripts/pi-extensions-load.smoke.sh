#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PI_BIN="$(command -v pi || true)"
if [ -z "$PI_BIN" ]; then
	printf 'pi-extensions load smoke: pi is required\n' >&2
	exit 1
fi

TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT
TARGET_HOME="$TEMP_DIR/home"
TARGET_AGENT="$TARGET_HOME/.pi/agent"
TARGET_EXTENSIONS="$TARGET_AGENT/extensions"
mkdir -p "$TARGET_EXTENSIONS" "$TEMP_DIR/tmp"

run_pi() {
	env -i \
		HOME="$TARGET_HOME" \
		PI_CODING_AGENT_DIR="$TARGET_AGENT" \
		PI_OFFLINE=1 \
		TMPDIR="$TEMP_DIR/tmp" \
		PATH="$PATH" \
		LC_ALL=C \
		LANG=C \
		"$PI_BIN" \
		--offline \
		--mode rpc \
		--no-session
}

# Negative control: a module in top-level extensions/ without a default export causes a failure.
cp "$ROOT/agent/extensions/lib/git-status-monitor.ts" "$TARGET_EXTENSIONS/git-status-monitor.ts"
if run_pi >"$TEMP_DIR/bad-stdout" 2>"$TEMP_DIR/bad-stderr" </dev/null; then
	printf 'pi-extensions load smoke: retired top-level helper did not cause a loader failure\n' >&2
	exit 1
fi
if ! grep -F "Extension does not export a valid factory function" "$TEMP_DIR/bad-stderr" >/dev/null; then
	cat "$TEMP_DIR/bad-stderr" >&2
	printf 'pi-extensions load smoke: loader control failed for an unexpected reason\n' >&2
	exit 1
fi

# Install with scripts/install.sh and make sure that Pi starts with no extension failure.
env -i \
	HOME="$TARGET_HOME" \
	PI_AGENT_HOME="$TARGET_AGENT" \
	PATH="$PATH" \
	LC_ALL=C \
	LANG=C \
	bash "$ROOT/scripts/install.sh" >/dev/null

if [ -e "$TARGET_EXTENSIONS/git-status-monitor.ts" ] || [ -L "$TARGET_EXTENSIONS/git-status-monitor.ts" ]; then
	printf 'pi-extensions load smoke: retired git-status-monitor.ts remains after install\n' >&2
	exit 1
fi

if ! run_pi >"$TEMP_DIR/stdout" 2>"$TEMP_DIR/stderr" </dev/null; then
	cat "$TEMP_DIR/stderr" >&2
	exit 1
fi

if grep -F "Failed to load extension" "$TEMP_DIR/stdout" "$TEMP_DIR/stderr" >/dev/null 2>&1; then
	cat "$TEMP_DIR/stdout" "$TEMP_DIR/stderr" >&2
	exit 1
fi

printf 'pi-extensions load smoke passed\n'
