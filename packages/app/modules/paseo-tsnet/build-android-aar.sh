#!/usr/bin/env bash
set -euo pipefail

# Builds the embedded userspace Tailscale (tsnet) Android arm64-v8a AAR using gomobile.
# Requires: go (>=1.27.4), ANDROID_HOME (or ANDROID_SDK_ROOT) with Android NDK installed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$SCRIPT_DIR/go"
OUT_DIR="$SCRIPT_DIR/android/libs"
OUT_AAR="$OUT_DIR/tsnetbridge.aar"

TS_OMIT_TAGS="ts_omit_logtail,ts_omit_ssh,ts_omit_taildrop,ts_omit_capture,ts_omit_tap,ts_omit_drive,ts_omit_webclient,ts_omit_kube,ts_omit_aws,ts_omit_bird,ts_omit_completion,ts_omit_debug,ts_omit_portlist,ts_omit_systray,ts_omit_tpm,ts_omit_wakeonlan,ts_omit_serve,ts_omit_acme,ts_omit_cloud,ts_omit_synology,ts_omit_dbus,ts_omit_iptables,ts_omit_resolved,ts_omit_networkmanager,ts_omit_sdnotify,ts_omit_posture,ts_omit_relayserver,ts_omit_appconnectors,ts_omit_advertiseexitnode,ts_omit_advertiseroutes"

mkdir -p "$OUT_DIR"

export PATH="$(go env GOPATH)/bin:$PATH"
if ! command -v gomobile >/dev/null 2>&1 || ! command -v gobind >/dev/null 2>&1; then
  echo "Installing gomobile & gobind..."
  go install golang.org/x/mobile/cmd/gomobile@latest
  go install golang.org/x/mobile/cmd/gobind@latest
fi

# Resolve Android NDK directory across local dev and GitHub Actions ubuntu runners.
if [ -z "${ANDROID_NDK_HOME:-}" ]; then
  if [ -n "${ANDROID_NDK_LATEST_HOME:-}" ] && [ -d "${ANDROID_NDK_LATEST_HOME}" ]; then
    export ANDROID_NDK_HOME="$ANDROID_NDK_LATEST_HOME"
  else
    SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
    if [ -n "$SDK" ] && [ -d "$SDK/ndk" ]; then
      ANDROID_NDK_HOME="$(find "$SDK/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
      export ANDROID_NDK_HOME
    fi
  fi
fi

echo "Using Go: $(go version)"
echo "Using ANDROID_NDK_HOME: ${ANDROID_NDK_HOME:-<auto>}"

cd "$GO_DIR"
go mod download
gomobile init

echo "Compiling $OUT_AAR (android/arm64, api 29)..."
gomobile bind \
  -target=android/arm64 \
  -androidapi 29 \
  -tags "$TS_OMIT_TAGS" \
  -ldflags="-s -w" \
  -o "$OUT_AAR" \
  .

ls -lh "$OUT_AAR"
sha256sum "$OUT_AAR"
