#!/usr/bin/env bash
# 官方 Antigravity Hook 桥接脚本：桌面端会话运行时静默向本机 antigravity-lan 登记 ConversationService 地址
# 支持 --silent 模式（Hook 挂载用，始终以 0 退出，绝不阻断 CLI 或桌面端）
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:${HOME}/bin:${PATH:-/usr/bin:/bin}"

SILENT=0
if [[ "${1:-}" == "--silent" ]]; then
  SILENT=1
fi

CONFIG_DIR="${AGY_LAN_CONFIG_DIR:-$HOME/.config/antigravity-lan}"
CONFIG_FILE="${CONFIG_DIR}/config.json"
TOKEN_FILE="${CONFIG_DIR}/bridge.token"

if [[ -z "${ANTIGRAVITY_LS_ADDRESS:-}" || -z "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  [[ "$SILENT" == "1" ]] && exit 0
  echo "未检测到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN（需在桌面端 Antigravity 会话或 Hook 中运行）" >&2
  exit 1
fi

if [[ "${ANTIGRAVITY_PROJECT_ID:-}" == "default-cli-project" ]]; then
  [[ "$SILENT" == "1" ]] && exit 0
  echo "检测到 CLI 会话环境，已跳过覆盖桌面端桥接登记" >&2
  exit 0
fi

if [[ ! -f "$TOKEN_FILE" ]]; then
  [[ "$SILENT" == "1" ]] && exit 0
  echo "未找到桥接令牌 $TOKEN_FILE，请先启动一次 agy-lan" >&2
  exit 1
fi

PORT="$(node -e '
  const fs = require("fs");
  try { console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).port || 8787); }
  catch { console.log(8787); }
' "$CONFIG_FILE" 2>/dev/null || echo 8787)"
BRIDGE_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE" 2>/dev/null || true)"

PAYLOAD="$(node -e '
  console.log(JSON.stringify({
    address: process.env.ANTIGRAVITY_LS_ADDRESS || "",
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || "",
    projectId: process.env.ANTIGRAVITY_PROJECT_ID || "",
    conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
  }));
' 2>/dev/null || true)"

if [[ -n "$BRIDGE_TOKEN" && -n "$PAYLOAD" ]]; then
  curl -fsS --max-time 2 -X POST "http://127.0.0.1:${PORT}/api/desktop/bridge/register" \
    -H "Content-Type: application/json" \
    -H "x-bridge-token: ${BRIDGE_TOKEN}" \
    -d "$PAYLOAD" >/dev/null 2>&1 || true
fi

[[ "$SILENT" == "1" ]] && exit 0
echo "✓ 桌面端 Antigravity 派单桥接登记成功"
