#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: $0 <output-directory> [arm64|x64|x86_64]" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "The macOS virtual desktop helper must be built on macOS." >&2
  exit 1
fi

OUTPUT_DIR="$1"
TARGET_ARCH="${2:-$(uname -m)}"
if [[ "$TARGET_ARCH" == "x64" ]]; then
  TARGET_ARCH="x86_64"
fi
if [[ "$TARGET_ARCH" != "arm64" && "$TARGET_ARCH" != "x86_64" ]]; then
  echo "Unsupported macOS architecture: $TARGET_ARCH" >&2
  exit 2
fi

mkdir -p "$OUTPUT_DIR"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_FILE="$SCRIPT_DIR/../native/macos-virtual-desktop/VirtualDesktopHelper.swift"
OUTPUT_BIN="$OUTPUT_DIR/csep-virtual-desktop-mac"

/usr/bin/xcrun swiftc -O \
  -target "${TARGET_ARCH}-apple-macosx11.0" \
  -swift-version 5 \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework ImageIO \
  -framework UniformTypeIdentifiers \
  -Xfrontend -disable-autolink-framework -Xfrontend ScreenCaptureKit \
  -Xlinker -weak_framework -Xlinker ScreenCaptureKit \
  "$SOURCE_FILE" \
  -o "$OUTPUT_BIN"

chmod +x "$OUTPUT_BIN"
echo "$OUTPUT_BIN"
