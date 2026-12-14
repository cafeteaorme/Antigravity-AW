# AGENT_DEPLOY.md — AI Agent 自动化部署执行规程

> 本文件专为 **AI Coding Agent**（Antigravity、Claude Code、Codex、Gemini CLI、Cursor 等）编写。  
> 当用户要求你部署 **Antigravity AW（AnyWhere）** 时，请严格按下列 Phase 0 → Phase 4 顺序执行并做确定性验证，不要跳过验收步骤。

---

## 目标与不变量

- **目标**：在当前宿主机（macOS 或 Linux）上拉取、初始化、启动并验收 `Antigravity-AW`（Antigravity AnyWhere）工作台服务。
- **零 npm 依赖**：绝对**不需要**运行 `npm install`（本项目无任何外部 npm 依赖）。
- **硬性安全红线**：
  1. 绝不向任何 Git 仓库提交 `~/.config/antigravity-lan/`、`~/.config/aw-shared/` 下的文件或用户访问口令。
  2. 若宿主机已存在 `~/.config/antigravity-lan/config.json`，**严禁覆盖用户原有口令**（除非用户明确要求重置）。
  3. 严禁自动配置公网无鉴权端口转发（仅监听局域网 / Tailscale 内网）。
  4. 必须使用非交互命令（`--yes` 或环境变量），**严禁**卡在 `read -p` 交互提示中。
- **跨 AW 协作说明**：若宿主机同时部署了 Codex AW，两套工作台会自动通过中性目录 `~/.config/aw-shared/` 同步工作区书签、Bark 配置与原子交接包（Cross-AW Handoff，24 小时 TTL）。

---

## 可选用户输入参数

在开始前检查用户是否指定了以下参数（若未指定则直接采用默认值，**不要**无故打断询问）：

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| 安装目录 (`INSTALL_DIR`) | `$HOME/Antigravity-AW` | 仓库克隆路径 |
| 监听端口 (`PORT`) | `8787` | 若 `8787` 已被其他非本服务进程占用，可改用 `8788` 并告知用户 |
| 初始口令 (`INIT_PIN`) | 留空（自动生成 6 位随机口令） | 若用户提供了口令，通过 `AGY_LAN_INIT_PIN` 传入 |

---

## Phase 0：宿主机环境预检（只读）

执行一次综合检查命令，收集 OS、Node 版本、`node:sqlite` 可用性、`agy` CLI、端口占用及已有配置状态：

```bash
uname -a
command -v git || echo "MISSING: git"
command -v node || echo "MISSING: node"
node -v 2>/dev/null || true
node -e 'const [a,b]=process.versions.node.split(".").map(Number); require("node:sqlite"); console.log("NODE_SQLITE_OK", a, b, (a>22||(a===22&&b>=5))?"PASS":"TOO_OLD")' 2>&1 || true
command -v agy || (test -x "$HOME/.local/bin/agy" && echo "$HOME/.local/bin/agy") || echo "MISSING: agy"
test -f "$HOME/.config/antigravity-lan/config.json" && echo "EXISTING_CONFIG=yes" || echo "EXISTING_CONFIG=no"
curl -fsS --max-time 2 http://127.0.0.1:8787/api/health 2>/dev/null || echo "PORT_8787_IDLE"
```

### 预检分支处理

1. **若 Node.js 缺失或版本 `< 22.5.0`（未输出 `PASS`）**：
   - **macOS**：优先检查 Homebrew（`command -v brew`），可用 `brew install node`（或 `brew upgrade node`）或 `nvm install 22 && nvm use 22`；若需安装 Homebrew 或修改全局运行时，先告知用户或直接按用户授权安装。
   - **Linux**：优先使用用户已安装的 `nvm`（`nvm install 22 && nvm use 22`）；若无 `nvm` 且有 sudo 权限，可按官方文档安装 Node 22 LTS（`https://nodejs.org/`）。
   - 安装完成后重新运行 Phase 0 中的 `node -e ...` 确认输出 `NODE_SQLITE_OK ... PASS` 再继续。
2. **若 `agy` CLI 缺失**：
   - 不阻断部署（桌面镜像视图与历史会话只读查看仍可正常启动），但必须在最终报告中明确提醒用户安装并登录 `agy` CLI 才能开启网页端多轮对话与旁路提问。
3. **若端口 `8787` 已被非本服务进程占用**：
   - 检查 `lsof -i :8787 -sTCP:LISTEN`（或 `ss -tlnp | grep 8787`）。若是旧版 Antigravity AW / Web / LAN 服务，正常升级重启即可；若是其他无关程序，改用 `--port 8788`（或用户指定端口）。

---

## Phase 1：克隆或更新仓库

```bash
INSTALL_DIR="${INSTALL_DIR:-$HOME/Antigravity-AW}"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" pull --ff-only
else
  git clone https://github.com/cafeteaorme/Antigravity-AW.git "$INSTALL_DIR"
fi
```

---

## Phase 2：无人值守初始化与安装常驻服务

- **若用户指定了口令**：
  ```bash
  cd "$INSTALL_DIR"
  AGY_LAN_INIT_PIN="<用户提供的口令>" AGY_LAN_PORT="${PORT:-8787}" ./scripts/install.sh --yes
  ```
- **若用户未指定口令（推荐首次自动生成随机 6 位口令）**：
  ```bash
  cd "$INSTALL_DIR"
  AGY_LAN_PORT="${PORT:-8787}" ./scripts/install.sh --yes
  ```
  > 注意捕获标准输出中 `[antigravity-lan] 首次初始化，已生成随机初始访问口令: XXXXXX` 这一行，并在最终回复中告知用户（若配置文件已存在，脚本会保留原有口令不会打印明文）。

### Linux 无 `systemd --user` 环境的兜底启动

如果宿主机是 Linux 且 `install.sh --yes` 提示未检测到 `systemd --user`（例如 Docker 容器或精简 WSL）：

```bash
mkdir -p "$HOME/.config/antigravity-lan/logs"
nohup node "$INSTALL_DIR/server/index.mjs" \
  > "$HOME/.config/antigravity-lan/logs/stdout.log" \
  2> "$HOME/.config/antigravity-lan/logs/stderr.log" &
sleep 1.5
```

如果宿主机启用了 Linux `systemd --user`，建议同时提示用户执行一次 `loginctl enable-linger "$USER"` 以便退出 SSH 后保持常驻。

---

## Phase 3：确定性健康验收（必须全部通过方可宣称完成）

运行内置体检命令、核心单测并验证 HTTP 健康接口：

```bash
"$HOME/bin/agy-lan" doctor
node --test "$INSTALL_DIR/tests/core.test.mjs"
```

> 若 `doctor` 提示配置权限偏宽、Hook 缺失或守护进程 PATH 过旧（如 `nvm` 升级后），可直接执行 `"$HOME/bin/agy-lan" doctor --fix` 一键自愈并重启。

同时做一次严格接口探活：

```bash
PORT="${PORT:-8787}"
curl -fsS "http://127.0.0.1:${PORT}/api/health"
curl -fsSI "http://127.0.0.1:${PORT}/" | head -n 5
```

**放行标准**：
1. `agy-lan doctor` 退出码为 `0`；
2. `node --test tests/core.test.mjs` 全部通过；
3. `/api/health` 返回 JSON 且包含 `"ok":true` 与具体 `"version"`；
4. 根路径 `/` 返回 `HTTP/1.1 200 OK`。

若任意一项失败，立即读取日志定位原因并修复：

```bash
tail -n 60 "$HOME/.config/antigravity-lan/logs/stderr.log" "$HOME/.config/antigravity-lan/logs/stdout.log"
```

---

## Phase 4：向用户交付的标准报告模板

验收通过后，请按以下要点清晰回复用户：

1. **服务状态**：运行中（版本号 + 监听端口 + 守护方式 `launchd` / `systemd` / 后台进程）。
2. **可点击访问地址**：
   - 本机地址：`http://127.0.0.1:<PORT>/`
   - 局域网 Wi-Fi 地址：`http://<LAN_IP>:<PORT>/`（来自 `agy-lan doctor` 输出）
   - Tailscale 地址：`http://<100.x.y.z>:<PORT>/`（如已安装 Tailscale）
3. **登录口令说明**：
   - 若为全新首次初始化且自动生成了随机口令，明确告知该 6 位口令并提示后续可在网页「设置」或终端 `agy-lan reset-pin` 修改；
   - 若沿用了已有配置，说明「已保留现有访问口令」。
4. **iPhone / iPad 快速使用提示**：
   - 手机连同一 Wi-Fi（或 Tailscale）→ Safari 打开局域网地址 → 输入口令解锁 → 分享菜单「添加到主屏幕」作为全屏 PWA 使用。
5. **待补项提醒（如有）**：
   - 例如 `agy` CLI 尚未登录、PATH 尚未包含 `~/bin`、macOS 防火墙首次弹窗需点允许入站连接、或 Linux 需执行 `loginctl enable-linger "$USER"`。

---

## 升级与卸载参考命令

- **升级到最新版**：
  ```bash
  git -C "$HOME/Antigravity-AW" pull --ff-only && "$HOME/bin/agy-lan" restart && "$HOME/bin/agy-lan" doctor
  ```
- **修改口令（非交互）**：
  ```bash
  AGY_LAN_NEW_PIN="<新口令>" "$HOME/bin/agy-lan" reset-pin
  ```
- **完全卸载常驻服务**（保留 `~/.config/antigravity-lan/` 配置）：
  ```bash
  "$HOME/bin/agy-lan" uninstall-daemon
  rm -f "$HOME/bin/agy-lan"
  ```
