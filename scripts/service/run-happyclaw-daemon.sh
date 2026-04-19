#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)
CURRENT_USER=$(id -un)
EXPECTED_USER=${HAPPYCLAW_DAEMON_USER:-}

if [ -n "$EXPECTED_USER" ] && [ "$CURRENT_USER" != "$EXPECTED_USER" ]; then
  echo "Expected to run as $EXPECTED_USER, but got $CURRENT_USER" >&2
  exit 1
fi

export HOME="${HOME:-${HAPPYCLAW_DAEMON_HOME:-/Users/$CURRENT_USER}}"
export USER="${USER:-$CURRENT_USER}"
export LOGNAME="${LOGNAME:-$CURRENT_USER}"
export PATH="${PATH:-/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
export TZ="${TZ:-Asia/Shanghai}"

if [ ! -f "$REPO_ROOT/package.json" ] || [ ! -f "$REPO_ROOT/Makefile" ]; then
  echo "HappyClaw repository root not found: $REPO_ROOT" >&2
  exit 1
fi

mkdir -p "$REPO_ROOT/data/logs"
cd "$REPO_ROOT"

exec make service-run
