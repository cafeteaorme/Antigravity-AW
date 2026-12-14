#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

NON_INTERACTIVE=0
SKIP_START=0
SKIP_HOOK=0
CUSTOM_PORT="${AGY_LAN_PORT:-}"

usage() {
  cat <<'EOF'
用法: ./scripts/install.sh [选项]

选项:
  -y, --yes, --non-interactive  无人值守模式（不阻塞等待交互输入，适合 AI Agent 或脚本部署）
  --port <PORT>                 指定初始监听端口（默认 8787，也可通过 AGY_LAN_PORT 指定）
  --skip-hook                   跳过写入 ~/.gemini/config/hooks.json 桌面桥接 Hook
  --skip-start                  仅完成初始化配置，不立即启动后台常驻服务
  -h, --help                    显示帮助

常用环境变量:
  AGY_LAN_INIT_PIN="123456"     首次初始化访问口令（4-64 位；未指定则自动生成 6 位随机口令并打印）
  AGY_LAN_PORT=8787             指定监听端口
  AGY_LAN_CONFIG_DIR=...        自定义配置目录（默认 ~/.config/antigravity-lan）
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes|--non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --port)
      CUSTOM_PORT="${2:-}"
      shift 2
      ;;
    --skip-hook)
      SKIP_HOOK=1
      shift
      ;;
    --skip-start)
      SKIP_START=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Auto-enable non-interactive mode when stdin is not a TTY (e.g. AI Agent / CI)
if [[ ! -t 0 ]]; then
  NON_INTERACTIVE=1
fi

echo "=== Antigravity AW（AnyWhere）一键安装向导 ==="

# 1. Check Node.js >= 22.5.0 (required for built-in node:sqlite)
if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js，请先安装 Node.js >= 22.5.0（推荐 Node 22 LTS 或 Node 24）" >&2
  echo "  macOS: brew install node" >&2
  echo "  官方下载: https://nodejs.org/" >&2
  exit 1
fi

NODE_VER="$(node -v)"
if ! node -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) process.exit(1);
'; then
  echo "错误：当前 Node.js 版本为 ${NODE_VER}，低于最低要求 >= 22.5.0（需要内置 node:sqlite 模块）。" >&2
  echo "请升级 Node.js 后重试：" >&2
  echo "  macOS (Homebrew): brew install node@22 或 brew upgrade node" >&2
  echo "  nvm:              nvm install 22 && nvm use 22" >&2
  echo "  官方下载:         https://nodejs.org/" >&2
  exit 1
fi
echo "✓ 检测到 Node.js: ${NODE_VER}（满足 >= 22.5.0）"

# 2. Check agy CLI
if command -v agy >/dev/null 2>&1 || [[ -x "$HOME/.local/bin/agy" ]]; then
  echo "✓ 检测到 agy CLI"
else
  echo "提示：未在 PATH 检测到 agy CLI。桌面镜像功能仍可直接运行；如需网页端新建/续聊与旁路提问，请先安装并登录 agy CLI。"
fi

# 3. Link ~/bin/agy-lan
chmod +x "${PROJECT_DIR}/scripts/agy-lan" "${PROJECT_DIR}/scripts/desktop-hook-register.sh" "${PROJECT_DIR}/scripts/install.sh"
mkdir -p "$HOME/bin"
ln -sf "${PROJECT_DIR}/scripts/agy-lan" "$HOME/bin/agy-lan"
echo "✓ 已创建命令链接: ~/bin/agy-lan"
if [[ ":$PATH:" != *":$HOME/bin:"* ]]; then
  echo "  提示：建议将 export PATH=\"\$HOME/bin:\$PATH\" 加入 ~/.zshrc 或 ~/.bashrc 后全局运行 agy-lan"
fi

# 4. Initialize config & access PIN if not configured yet
CONFIG_DIR="${AGY_LAN_CONFIG_DIR:-$HOME/.config/antigravity-lan}"
CONFIG_FILE="${CONFIG_DIR}/config.json"

if [[ ! -f "$CONFIG_FILE" ]]; then
  init_pin="${AGY_LAN_INIT_PIN:-}"
  if [[ -z "$init_pin" && "$NON_INTERACTIVE" == "0" ]]; then
    echo ""
    read -r -s -p "请设置初始访问口令（4-64位，直接回车则自动生成 6 位随机口令）: " init_pin
    echo ""
  fi

  if [[ -n "$init_pin" ]]; then
    AGY_LAN_PORT="${CUSTOM_PORT:-8787}" AGY_LAN_INIT_PIN="$init_pin" AGY_LAN_CONFIG_DIR="$CONFIG_DIR" \
      node --input-type=module -e "
        import { initConfig, setPin } from '${PROJECT_DIR}/server/config.mjs';
        initConfig(process.env.AGY_LAN_INIT_PIN);
        setPin(process.env.AGY_LAN_INIT_PIN);
        console.log('✓ 初始访问口令已设置（scrypt 加盐哈希存储于 ' + process.env.AGY_LAN_CONFIG_DIR + '/config.json）');
      "
  else
    AGY_LAN_PORT="${CUSTOM_PORT:-8787}" AGY_LAN_CONFIG_DIR="$CONFIG_DIR" \
      node --input-type=module -e "
        import { initConfig } from '${PROJECT_DIR}/server/config.mjs';
        initConfig();
      "
  fi
else
  echo "✓ 检测到已有配置文件: ${CONFIG_FILE}（保留现有口令与设置）"
  if [[ -n "$CUSTOM_PORT" ]]; then
    AGY_LAN_PORT="$CUSTOM_PORT" AGY_LAN_CONFIG_DIR="$CONFIG_DIR" node --input-type=module -e "
      import { saveConfig } from '${PROJECT_DIR}/server/config.mjs';
      saveConfig({ port: Number(process.env.AGY_LAN_PORT) });
      console.log('✓ 已更新监听端口为: ' + process.env.AGY_LAN_PORT);
    "
  fi
fi

# 5. Install official global desktop bridge hook
if [[ "$SKIP_HOOK" == "0" ]]; then
  "$HOME/bin/agy-lan" install-hook
else
  echo "○ 已按参数跳过桌面桥接 Hook 安装"
fi

# 6. Start service
echo ""
if [[ "$SKIP_START" == "1" ]]; then
  echo "✓ 初始化已完成（已按 --skip-start 跳过自动启动）。"
  echo "  稍后可执行：agy-lan start（macOS）或 agy-lan install-systemd（Linux）"
  exit 0
fi

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Darwin" ]]; then
  "$HOME/bin/agy-lan" start
elif [[ "$OS_NAME" == "Linux" ]]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    "$HOME/bin/agy-lan" install-systemd
  else
    echo "安装完成！当前 Linux 环境未启用 systemd --user，可直接运行以下命令启动服务："
    echo "  node ${PROJECT_DIR}/server/index.mjs"
    echo "或使用后台运行：nohup node ${PROJECT_DIR}/server/index.mjs > ${CONFIG_DIR}/logs/stdout.log 2>&1 &"
  fi
else
  echo "安装完成！运行以下命令启动服务："
  echo "  node ${PROJECT_DIR}/server/index.mjs"
fi
