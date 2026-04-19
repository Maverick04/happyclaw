#!/bin/sh
set -eu

LABEL="com.happyclaw.daemon"
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)
TARGET_PLIST="/Library/LaunchDaemons/$LABEL.plist"
INSTALL_ROOT="/Library/Application Support/HappyClaw"
INSTALLED_WRAPPER="$INSTALL_ROOT/run-happyclaw-daemon.sh"
LOG_DIR="$REPO_ROOT/data/logs"

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 权限运行，例如：sudo make service-install-daemon" >&2
  exit 1
fi

TARGET_USER=${HAPPYCLAW_TARGET_USER:-${SUDO_USER:-$(stat -f %Su "$REPO_ROOT")}}
TARGET_HOME=${HAPPYCLAW_TARGET_HOME:-/Users/$TARGET_USER}
TARGET_GROUP=$(id -gn "$TARGET_USER")
STDOUT_LOG="$LOG_DIR/happyclaw-daemon.out.log"
STDERR_LOG="$LOG_DIR/happyclaw-daemon.err.log"
PATH_VALUE="${HAPPYCLAW_DAEMON_PATH:-/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
TZ_VALUE="${HAPPYCLAW_DAEMON_TZ:-Asia/Shanghai}"

mkdir -p "$LOG_DIR"
touch "$STDOUT_LOG" "$STDERR_LOG"
chown "$TARGET_USER:$TARGET_GROUP" "$STDOUT_LOG" "$STDERR_LOG"
chmod 644 "$STDOUT_LOG" "$STDERR_LOG"

install -d -o root -g wheel -m 755 "$INSTALL_ROOT"

TMP_WRAPPER=$(mktemp)
TMP_PLIST=$(mktemp)
trap 'rm -f "$TMP_WRAPPER" "$TMP_PLIST"' EXIT

cat > "$TMP_WRAPPER" <<EOF
#!/bin/sh
set -eu

REPO_ROOT="$REPO_ROOT"
CURRENT_USER=\$(id -un)
EXPECTED_USER=\${HAPPYCLAW_DAEMON_USER:-}

if [ -n "\$EXPECTED_USER" ] && [ "\$CURRENT_USER" != "\$EXPECTED_USER" ]; then
  echo "Expected to run as \$EXPECTED_USER, but got \$CURRENT_USER" >&2
  exit 1
fi

export HOME="\${HOME:-\${HAPPYCLAW_DAEMON_HOME:-$TARGET_HOME}}"
export USER="\${USER:-$TARGET_USER}"
export LOGNAME="\${LOGNAME:-$TARGET_USER}"
export PATH="\${PATH:-$PATH_VALUE}"
export TZ="\${TZ:-$TZ_VALUE}"

if [ ! -f "\$REPO_ROOT/package.json" ] || [ ! -f "\$REPO_ROOT/Makefile" ]; then
  echo "HappyClaw repository root not found: \$REPO_ROOT" >&2
  exit 1
fi

mkdir -p "\$REPO_ROOT/data/logs"
cd "\$REPO_ROOT"

exec make service-run
EOF

install -o root -g wheel -m 755 "$TMP_WRAPPER" "$INSTALLED_WRAPPER"

cat > "$TMP_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$INSTALLED_WRAPPER</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>UserName</key>
  <string>$TARGET_USER</string>
  <key>WorkingDirectory</key>
  <string>$REPO_ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$TARGET_HOME</string>
    <key>USER</key>
    <string>$TARGET_USER</string>
    <key>LOGNAME</key>
    <string>$TARGET_USER</string>
    <key>PATH</key>
    <string>$PATH_VALUE</string>
    <key>TZ</key>
    <string>$TZ_VALUE</string>
    <key>HAPPYCLAW_DAEMON_USER</key>
    <string>$TARGET_USER</string>
    <key>HAPPYCLAW_DAEMON_HOME</key>
    <string>$TARGET_HOME</string>
  </dict>
  <key>StandardOutPath</key>
  <string>$STDOUT_LOG</string>
  <key>StandardErrorPath</key>
  <string>$STDERR_LOG</string>
</dict>
</plist>
EOF

plutil -lint "$TMP_PLIST"

if [ -f "$TARGET_PLIST" ]; then
  launchctl bootout system/"$LABEL" 2>/dev/null || true
  rm -f "$TARGET_PLIST"
fi

install -m 644 "$TMP_PLIST" "$TARGET_PLIST"
launchctl bootstrap system "$TARGET_PLIST"
launchctl enable system/"$LABEL"

echo "✅ LaunchDaemon 已安装: $TARGET_PLIST"
echo "   Label: $LABEL"
echo "   UserName: $TARGET_USER"
echo "   WorkingDirectory: $REPO_ROOT"
echo "   Runner: $INSTALLED_WRAPPER"
