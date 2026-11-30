#!/usr/bin/env bash
#
# Build this checkout as a pacman package and install it over the local OpenScreen.
#
# For a developer's own machine (Arch and derivatives): the package is checked against THIS
# machine's glibc (OPENSCREEN_SYMBOL_FLOOR=host), so it is not one to publish.
#
# In order:
#   1. asks for the sudo password, so the rest runs unattended;
#   2. rebuilds the native binaries if the packaging guard (scripts/before-pack.cjs) says
#      they are missing or older than their sources;
#   3. builds the app and packs it (pacman target only);
#   4. stops the installed app, its MCP servers included, as late as possible;
#   5. installs the package with `pacman -U`;
#   6. starts the app again if its window was open.
#
# The running app keeps working during steps 1 to 3: nothing is stopped until the package
# exists. Stopping the app ends a recording in progress, which is why the script asks first
# when a window is open.
#
# Usage:  scripts/install-local-linux.sh [options]
#
#   --native        rebuild the native binaries even if the guard accepts them
#   --skip-native   never rebuild them; the pack step fails if they are stale
#   --build-only    stop once the package is built: nothing is stopped or installed
#   --keep-mcp      leave running `openscreen mcp` servers alone (they keep the old version
#                   until their client restarts them)
#   --launch        start the app after the install even if it was not running
#   --no-launch     never start it
#   -y, --yes       do not ask before stopping a running app
#   -h, --help      this text

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALLED_EXE="/opt/Openscreen/openscreen"
PACKAGE_NAME="openscreen"

NATIVE="auto"
LAUNCH="auto"
BUILD_ONLY=0
KEEP_MCP=0
ASSUME_YES=0

usage() {
	# The header above, without its shebang and comment markers.
	sed -n '3,/^$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--native) NATIVE="always" ;;
		--skip-native) NATIVE="never" ;;
		--build-only) BUILD_ONLY=1 ;;
		--keep-mcp) KEEP_MCP=1 ;;
		--launch) LAUNCH="always" ;;
		--no-launch) LAUNCH="never" ;;
		-y | --yes) ASSUME_YES=1 ;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			echo "unknown option: $1" >&2
			usage >&2
			exit 2
			;;
	esac
	shift
done

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

# Top-level processes of the installed app, one "pid args" per line. Chromium's own children
# (--type=zygote, renderer, gpu...) follow their parent and are left out.
installed_processes() {
	pgrep -af "^${INSTALLED_EXE}( |\$)" | grep -v -- ' --type=' || true
}
gui_pids() { installed_processes | awk '$3 != "mcp" { print $1 }'; }
mcp_pids() { installed_processes | awk '$3 == "mcp" { print $1 }'; }

# SIGTERM, ten seconds to quit, then SIGKILL for whatever is left.
stop_pids() {
	local pids=("$@") pid waited=0
	[[ ${#pids[@]} -gt 0 ]] || return 0
	kill -TERM "${pids[@]}" 2>/dev/null || true
	while [[ $waited -lt 20 ]]; do
		local alive=0
		for pid in "${pids[@]}"; do
			kill -0 "$pid" 2>/dev/null && alive=1
		done
		[[ $alive -eq 1 ]] || return 0
		sleep 0.5
		waited=$((waited + 1))
	done
	kill -KILL "${pids[@]}" 2>/dev/null || true
}

build_native() {
	npm run fetch:ffmpeg:sdk
	npm run build:native:linux
	npm run build:native:keytickd
	npm run fetch:onnxruntime
	npm run build:native:compositor:linux
}

[[ "$(uname -s)" == "Linux" ]] || die "this script is for Linux."
[[ $EUID -ne 0 ]] || die "run it as yourself: it calls sudo for the install step only."
cd "$ROOT"
[[ -d node_modules ]] || die "node_modules is missing: run 'npm ci' first."
if [[ $BUILD_ONLY -eq 0 ]]; then
	command -v pacman >/dev/null || die "pacman not found: this script installs the pacman package only."
fi

# A package for this machine: compare symbol versions against its own glibc, not the release floor.
export OPENSCREEN_SYMBOL_FLOOR="${OPENSCREEN_SYMBOL_FLOOR:-host}"

STAMP="$(mktemp)"
TSC_LOG="$(mktemp)"
SUDO_KEEPALIVE=""
TSC_PID=""
cleanup() {
	rm -f "$STAMP" "$TSC_LOG"
	[[ -z "$SUDO_KEEPALIVE" ]] || kill "$SUDO_KEEPALIVE" 2>/dev/null || true
	[[ -z "$TSC_PID" ]] || kill "$TSC_PID" 2>/dev/null || true
}
trap cleanup EXIT

GUI_WAS_RUNNING=0
if [[ $BUILD_ONLY -eq 0 ]]; then
	if [[ -n "$(gui_pids)" ]]; then
		GUI_WAS_RUNNING=1
		if [[ $ASSUME_YES -eq 0 ]]; then
			echo "OpenScreen is running. It will be stopped once the new package is built,"
			echo "which ends any recording in progress."
			read -r -p "Continue? [Y/n] " answer
			[[ -z "$answer" || "$answer" =~ ^[Yy] ]] || die "stopped at your request; nothing was changed."
		fi
	fi

	step "sudo (asked now, used for the install at the end)"
	sudo -v
	# The build outlasts sudo's timestamp: keep it fresh until this script exits.
	(while kill -0 "$$" 2>/dev/null; do
		sudo -n -v 2>/dev/null || exit 0
		sleep 50
	done) &
	SUDO_KEEPALIVE=$!
fi

step "Third-party licenses"
npm run licenses:generate

case "$NATIVE" in
	always)
		step "Native binaries (--native)"
		build_native
		;;
	never)
		step "Native binaries: skipped (--skip-native)"
		;;
	auto)
		step "Native binaries"
		if guard_output="$(node scripts/before-pack.cjs 2>&1)"; then
			echo "up to date with their sources; not rebuilt."
		else
			echo "the packaging guard refuses them:"
			printf '%s\n' "$guard_output" | sed -n '1,12p' | sed 's/^/    /'
			echo "rebuilding."
			build_native
		fi
		;;
esac

step "App (type check + vite)"
# The type check and the bundle read the same sources and neither needs the other's output,
# so they run side by side. The type check's output is kept and shown after vite's only if
# it fails, not in the middle of it.
npx vp check --no-fmt --no-lint >"$TSC_LOG" 2>&1 &
TSC_PID=$!
npx vp build
if ! wait "$TSC_PID"; then
	cat "$TSC_LOG"
	die "the type check failed (npx vp check --no-fmt --no-lint); nothing was packaged."
fi
TSC_PID=""

step "Package (pacman)"
# zstd, where the release build keeps electron-builder's xz: this package is unpacked on
# this machine a moment later and never downloaded. Measured on this app (850 MB installed):
# 27 s to compress with xz, 4 s with zstd.
npx electron-builder --linux pacman --config.npmRebuild=false --config.pacman.compression=zstd

VERSION="$(node -p "require('./package.json').version")"
PACKAGE="release/${VERSION}/Openscreen-Linux-${VERSION}.pacman"
[[ -f "$PACKAGE" ]] || die "expected the package at $PACKAGE, and it is not there."
[[ "$PACKAGE" -nt "$STAMP" ]] || die "$PACKAGE is older than this run: the pack step did not write it."
echo "built $PACKAGE ($(du -h "$PACKAGE" | cut -f1))"

if [[ $BUILD_ONLY -eq 1 ]]; then
	echo
	echo "--build-only: nothing stopped, nothing installed. To install it yourself:"
	echo "    sudo pacman -U $ROOT/$PACKAGE"
	exit 0
fi

step "Stopping the installed app"
mapfile -t gui < <(gui_pids)
mapfile -t mcp < <(mcp_pids)
[[ ${#gui[@]} -eq 0 ]] || GUI_WAS_RUNNING=1
if [[ ${#gui[@]} -gt 0 ]]; then
	echo "app: ${gui[*]}"
	stop_pids "${gui[@]}"
fi
STOPPED_MCP=0
if [[ ${#mcp[@]} -gt 0 ]]; then
	if [[ $KEEP_MCP -eq 1 ]]; then
		echo "MCP servers left running (--keep-mcp): ${mcp[*]}"
	else
		echo "MCP servers: ${mcp[*]}"
		stop_pids "${mcp[@]}"
		STOPPED_MCP=${#mcp[@]}
	fi
fi
[[ ${#gui[@]} -gt 0 || ${#mcp[@]} -gt 0 ]] || echo "nothing was running."

step "Installing"
sudo pacman -U --noconfirm "$PACKAGE"
pacman -Q "$PACKAGE_NAME"

if [[ "$LAUNCH" == "always" || ("$LAUNCH" == "auto" && $GUI_WAS_RUNNING -eq 1) ]]; then
	step "Starting OpenScreen"
	setsid -f "$INSTALLED_EXE" >/dev/null 2>&1 </dev/null
	echo "started."
fi

echo
echo "Done: $(pacman -Q "$PACKAGE_NAME") installed from $(git rev-parse --abbrev-ref HEAD)@$(git rev-parse --short HEAD)$(git diff --quiet || echo ' + uncommitted changes')."
if [[ $STOPPED_MCP -gt 0 ]]; then
	echo "Stopped $STOPPED_MCP MCP server(s): reconnect them from their clients (/mcp in Claude Code)."
fi
