#!/usr/bin/env bash
# 官方 Antigravity Hook 桥接脚本：桌面端会话运行时静默向本机 antigravity-lan 登记 ConversationService 地址
# 支持 --silent 模式（Hook 挂载用，始终以 0 退出并按官方 protojson 规范输出 {}，绝不阻断 CLI 或桌面端）
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:${HOME}/bin:${PATH:-/usr/bin:/bin}"

SILENT=0
if [[ "${1:-}" == "--silent" ]]; then
  SILENT=1
fi

finish_silent_ok() {
  if [[ "$SILENT" == "1" ]]; then
    printf '{}\n'
    exit 0
  fi
}

CONFIG_DIR="${AGY_LAN_CONFIG_DIR:-$HOME/.config/antigravity-lan}"
CONFIG_FILE="${CONFIG_DIR}/config.json"
TOKEN_FILE="${CONFIG_DIR}/bridge.token"
BRIDGE_FILE="${CONFIG_DIR}/desktop-bridge.json"

if [[ -z "${ANTIGRAVITY_LS_ADDRESS:-}" || -z "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  finish_silent_ok
  echo "未检测到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN（需在桌面端 Antigravity 会话或 Hook 中运行）" >&2
  exit 1
fi

# 严格跳过 CLI 会话环境，避免覆盖桌面端桥接
if [[ "${ANTIGRAVITY_PROJECT_ID:-}" == "default-cli-project" ]] \
  || [[ "${ANTIGRAVITY_APP_DATA_DIR:-}" == *"/antigravity-cli" ]] \
  || [[ "${ANTIGRAVITY_LS_VERSION:-}" == cli-* ]]; then
  finish_silent_ok
  echo "检测到 CLI 会话环境，已跳过覆盖桌面端桥接登记" >&2
  exit 0
fi

PORT="$(node -e '
  const fs = require("fs");
  try { console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).port || 8787); }
  catch { console.log(8787); }
' "$CONFIG_FILE" 2>/dev/null || echo 8787)"

PAYLOAD="$(node -e '
  console.log(JSON.stringify({
    address: process.env.ANTIGRAVITY_LS_ADDRESS || "",
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || "",
    projectId: process.env.ANTIGRAVITY_PROJECT_ID || "",
    conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
    appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || "",
    lsVersion: process.env.ANTIGRAVITY_LS_VERSION || "",
  }));
' 2>/dev/null || true)"

POSTED=0
if [[ -f "$TOKEN_FILE" && -n "$PAYLOAD" ]]; then
  BRIDGE_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE" 2>/dev/null || true)"
  if [[ -n "$BRIDGE_TOKEN" ]]; then
    if curl --noproxy '*' -fsS --connect-timeout 1 --max-time 2 -X POST "http://127.0.0.1:${PORT}/api/desktop/bridge/register" \
      -H "Content-Type: application/json" \
      -H "x-bridge-token: ${BRIDGE_TOKEN}" \
      -d "$PAYLOAD" >/dev/null 2>&1; then
      POSTED=1
    fi
  fi
fi

# 若 antigravity-lan 服务恰巧重启中未能接单，先验证本机 ConversationService 真正可达后再原子落盘兜底
if [[ "$POSTED" == "0" ]]; then
  PROBE_ADDR="${ANTIGRAVITY_LS_ADDRESS}"
  PROBE_CANDIDATES=("$PROBE_ADDR")
  if [[ "$PROBE_ADDR" == localhost:* ]]; then
    PROBE_CANDIDATES=("127.0.0.1:${PROBE_ADDR#localhost:}" "$PROBE_ADDR")
  fi
  PROBE_OK=0
  for CAND_ADDR in "${PROBE_CANDIDATES[@]}"; do
    if curl --noproxy '*' -fsS --connect-timeout 1 --max-time 1 -X POST "http://${CAND_ADDR}/product.v1.ConversationService/ListConversations" \
      -H "Content-Type: application/json" \
      -H "Connect-Protocol-Version: 1" \
      -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
      -d '{"pageSize":1}' >/dev/null 2>&1; then
      PROBE_OK=1
      break
    fi
  done
  if [[ "$PROBE_OK" == "1" ]]; then
    node -e '
      const fs = require("fs");
      const path = require("path");
      const crypto = require("crypto");
      const target = process.argv[1];
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const nowIso = new Date().toISOString();
      const doc = {
        address: String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim(),
        csrfToken: String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim(),
        projectId: String(process.env.ANTIGRAVITY_PROJECT_ID || "").trim(),
        conversationId: String(process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim(),
        registeredAt: nowIso,
        verified: true,
        verifiedAt: nowIso,
      };
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, target);
    ' "$BRIDGE_FILE" >/dev/null 2>&1 || true
    POSTED=1
  fi
fi

finish_silent_ok
if [[ "$POSTED" == "1" ]]; then
  echo "✓ 桌面端 Antigravity 派单桥接登记成功"
else
  echo "✗ 当前环境中的 ANTIGRAVITY_LS_ADDRESS (${ANTIGRAVITY_LS_ADDRESS}) 不可达，请从 Dock/访达重启桌面端后重试" >&2
  exit 1
fi
