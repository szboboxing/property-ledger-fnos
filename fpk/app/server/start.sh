#!/bin/bash
# 应用内启动器：以应用用户身份运行，由 cmd/main 调起
# 产出：nohup 启动 server.js，PID 写入数据目录

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="${TRIM_PKGVAR:-$APP_DIR}/app.log"
PIDF="${TRIM_PKGVAR:-$APP_DIR}/app.pid"
NODE_BIN="${NODE_BIN:-node}"

if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF" 2>/dev/null)" 2>/dev/null; then
  exit 0
fi

cd "$APP_DIR" || exit 1
nohup "$NODE_BIN" "$APP_DIR/server.js" >> "$LOG" 2>&1 &
echo $! > "$PIDF"
exit 0
