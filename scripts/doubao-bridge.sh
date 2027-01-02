#!/bin/sh
# Start or reuse the official Doubao client with a loopback DevTools port.
# Both direct starts and the login agent ask before restarting a running client.
# Set DOUBAO_DOCK_BRIDGE_RESTART=1 only to explicitly enable automatic restart.
set -eu

PORT="${DOUBAO_DOCK_BRIDGE_PORT:-9222}"
MODE="${1:-start}"
PLATFORM="$(uname -s)"
RESTART_MESSAGE='检测到豆包已在运行但未开启调试端口。当前签名桥模式需要通过该端口连接豆包，由官方客户端为请求签名。调试端口需要在豆包启动时开启，因此需要退出并重新启动豆包。是否现在重启？请先保存未完成的内容；退出豆包会中断其中的其他会话。'

case "$MODE" in
  start|""|--ensure) ;;
  *) echo "usage: $0 [--ensure]" >&2; exit 2 ;;
esac
case "$PORT" in
  ''|*[!0-9]*) echo 'DOUBAO_DOCK_BRIDGE_PORT must be an integer from 1 to 65535.' >&2; exit 2 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo 'DOUBAO_DOCK_BRIDGE_PORT must be an integer from 1 to 65535.' >&2
  exit 2
fi

port_open() {
  curl -fsS --max-time 1 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1
}

client_running() {
  for client_name in Doubao doubao; do
    if pgrep -x "$client_name" >/dev/null 2>&1; then
      return 0
    else
      process_status=$?
      if [ "$process_status" -ne 1 ]; then
        echo '无法确认豆包是否已在运行，已停止启动。请检查系统进程查询权限后重试。' >&2
        exit 1
      fi
    fi
  done
  return 1
}

auto_restart_allowed() {
  case "${DOUBAO_DOCK_BRIDGE_RESTART:-false}" in
    1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) return 0 ;;
    *) return 1 ;;
  esac
}

confirm_restart() {
  if [ "$PLATFORM" = Darwin ] && command -v osascript >/dev/null 2>&1; then
    # Bring login-agent prompts forward and bound the wait. Dismissal, timeout
    # and a failed GUI call all leave the client untouched.
    choice="$(osascript -e 'activate' -e 'button returned of (display dialog "检测到豆包已在运行但未开启调试端口。当前签名桥模式需要通过该端口连接豆包，由官方客户端为请求签名。调试端口需要在豆包启动时开启，因此需要退出并重新启动豆包。是否现在重启？请先保存未完成的内容；退出豆包会中断其中的其他会话。" with title "豆包调试端口" buttons {"我自己手动退出", "退出并重启（带调试端口）"} default button "我自己手动退出" cancel button "我自己手动退出" giving up after 120)' 2>/dev/null)" || return 1
    [ "$choice" = '退出并重启（带调试端口）' ]
  elif command -v zenity >/dev/null 2>&1; then
    zenity --question --title='豆包调试端口' --text="$RESTART_MESSAGE" \
      --ok-label='退出并重启（带调试端口）' --cancel-label='我自己手动退出' --default-cancel --timeout=120 2>/dev/null
  elif command -v kdialog >/dev/null 2>&1; then
    kdialog --title '豆包调试端口' --yesno "$RESTART_MESSAGE" --defaultno \
      --yes-label '退出并重启（带调试端口）' --no-label '我自己手动退出' 2>/dev/null
  elif [ -t 0 ]; then
    printf '%s\n1) 退出并重启（带调试端口）\n2) 我自己手动退出（默认）\n请选择 [2]: ' "$RESTART_MESSAGE" >&2
    read -r choice || return 1
    [ "$choice" = 1 ]
  else
    echo "$RESTART_MESSAGE" >&2
    echo '无法显示确认窗口。请先手动退出豆包，再重新运行此脚本。' >&2
    return 1
  fi
}

stop_client() {
  if [ "$PLATFORM" = Darwin ]; then
    osascript -e 'tell application "Doubao" to quit' >/dev/null 2>&1 || true
  else
    pkill -TERM -x Doubao >/dev/null 2>&1 || true
    pkill -TERM -x doubao >/dev/null 2>&1 || true
  fi
  i=0
  while client_running && [ "$i" -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
  if client_running; then
    echo '豆包尚未退出，已停止重启。请保存内容并手动退出后重试。' >&2
    return 1
  fi
}

# An existing debugging endpoint can be reused even if the install path moved.
if port_open; then
  echo "Doubao DevTools port $PORT is already open; reusing it."
  exit 0
fi

RESTART_APPROVED=false
if client_running; then
  if ! auto_restart_allowed && ! confirm_restart; then
    echo '豆包保持运行。请手动退出豆包后重新运行此脚本。' >&2
    exit 1
  fi
  # Recheck after the prompt in case another session opened the port meanwhile.
  if port_open; then
    echo "Doubao DevTools port $PORT is already open; reusing it."
    exit 0
  fi
  RESTART_APPROVED=true
fi

case "$PLATFORM" in
  Darwin) APP="${DOUBAO_DOCK_CLIENT_PATH:-/Applications/Doubao.app/Contents/MacOS/Doubao}" ;;
  *) APP="${DOUBAO_DOCK_CLIENT_PATH:-$(command -v doubao || echo /opt/Doubao/doubao)}" ;;
esac
if [ ! -x "$APP" ]; then
  echo "Doubao client not found at $APP" >&2
  exit 1
fi

# The process may have changed while discovery or the confirmation was running.
if port_open; then
  echo "Doubao DevTools port $PORT is already open; reusing it."
  exit 0
fi
if client_running; then
  if [ "$RESTART_APPROVED" != true ]; then
    if ! auto_restart_allowed && ! confirm_restart; then
      echo '豆包保持运行。请手动退出豆包后重新运行此脚本。' >&2
      exit 1
    fi
    if port_open; then
      echo "Doubao DevTools port $PORT is already open; reusing it."
      exit 0
    fi
  fi
  if client_running; then stop_client || exit 1; fi
fi

# Another session may have finished preparing the bridge while we waited for
# exit. Reuse it, or preserve a newly opened client for the next user action.
if port_open; then
  echo "Doubao DevTools port $PORT is already open; reusing it."
  exit 0
fi
if client_running; then
  echo '检测到豆包在退出检查后重新运行，已停止启动。请确认客户端状态后重新运行此脚本。' >&2
  exit 1
fi

nohup "$APP" --remote-debugging-address=127.0.0.1 --remote-debugging-port="$PORT" \
  >/dev/null 2>&1 &

i=0
while [ "$i" -lt 60 ]; do
  if port_open; then
    echo "Doubao started with DevTools port $PORT."
    exit 0
  fi
  sleep 0.2
  i=$((i + 1))
done

# The endpoint can become ready during the last wait as well.
if port_open; then
  echo "Doubao started with DevTools port $PORT."
  exit 0
fi

echo "Doubao did not open DevTools port $PORT." >&2
exit 1
