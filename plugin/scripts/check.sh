#!/usr/bin/env bash
# Structural checks for the plugin. BASE_REF defaults to origin/main.
# Set DLOOP_SKIP_CLAUDE=1 to run only the offline checks.
set -uo pipefail
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'
cd "$(dirname "$0")/.." || exit 2
exec node scripts/check.js
