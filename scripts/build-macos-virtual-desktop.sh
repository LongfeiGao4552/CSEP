#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <output-directory>" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "The macOS virtual desktop helper must be built on macOS." >&2
  exit 1
fi

OUTPUT_DIR="$1"
mkdir -p "$OUTPUT_DIR"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_FILE="$SCRIPT_DIR/../native/macos-virtual-desktop/VirtualDesktopHelper.swift"
OUTPUT_BIN="$OUTPUT_DIR/csep-virtual-desktop-mac"

swiftc -O \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework ImageIO \
  -framework ScreenCaptureKit \
  -framework UniformTypeIdentifiers \
  "$SOURCE_FILE" \
  -o "$OUTPUT_BIN"

chmod +x "$OUTPUT_BIN"
echo "$OUTPUT_BIN"
