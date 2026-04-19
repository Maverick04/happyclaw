#!/bin/sh
set -eu

LABEL="com.happyclaw.daemon"
TARGET_PLIST="/Library/LaunchDaemons/$LABEL.plist"
INSTALL_ROOT="/Library/Application Support/HappyClaw"
INSTALLED_WRAPPER="$INSTALL_ROOT/run-happyclaw-daemon.sh"

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 权限运行，例如：sudo make service-uninstall-daemon" >&2
  exit 1
fi

launchctl bootout system/"$LABEL" 2>/dev/null || true
rm -f "$TARGET_PLIST"
rm -f "$INSTALLED_WRAPPER"
rmdir "$INSTALL_ROOT" 2>/dev/null || true

echo "✅ LaunchDaemon 已卸载: $LABEL"
