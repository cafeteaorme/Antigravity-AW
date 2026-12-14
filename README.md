# Antigravity AW（AnyWhere）

**Antigravity AW（AnyWhere）** 是面向 **iPhone / iPad / 局域网与 Tailscale 浏览器** 的随时随地直连 Antigravity 工作台。  
**零外部 npm 依赖**，纯 Node.js（`>= 22.5`）驱动，不经过第三方云端中转、手机端免代理，直连你本机运行的 Antigravity 环境（支持 **macOS** 与 **Linux**）。

---

## 最快上手：交给你的 AI Agent 自动部署

如果你正在使用 **Antigravity、Claude Code、Codex、Gemini CLI、Cursor** 等任意支持终端命令的 AI Agent，直接复制下面这段话发给它即可自动完成环境体检、安装配置、常驻守护与健康验收：

```text
请拉取仓库 https://github.com/cafeteaorme/Antigravity-AW 并严格按照仓库根目录的 AGENT_DEPLOY.md 执行部署：
1. 先检查本机 Node.js (>=22.5.0) 与 agy CLI 环境；
2. 克隆到 ~/Antigravity-AW（或你推荐的工作目录），以非交互模式运行 ./scripts/install.sh --yes 完成初始化与开机常驻；
3. 运行 agy-lan doctor 并校验 http://127.0.0.1:8787/api/health 返回 ok:true；
4. 最后把本机地址、局域网 Wi-Fi 地址、Tailscale 地址（如有）、初始访问口令（若是首次自动生成）以及 iPhone 添加 PWA 的步骤整理给我。
```

> Agent 完整可执行规程详见 [AGENT_DEPLOY.md](./AGENT_DEPLOY.md)。

---

## 核心特性（v2.14.0）

### 1. 桌面端 Antigravity 1:1 实时镜像与联动
- **原生 SQLite 索引直连 + 2 秒实时同步**：只读读取 `~/.gemini/antigravity/conversation_summaries.db` 与 `transcript_full.jsonl`，即使桌面端离线也保留官方标题、项目归属、真实工作区路径、步数与完整回复（无截断）。
- **按项目分组 & 3 档活跃优先排序**：支持 `按项目 / 全部` 分组、`置顶 + 活跃优先（默认）/ 置顶 + 最近活动 / 纯最近活动` 3 档排序、`全部 / 星标 / Swarm / 运行中 / 已归档` 5 态筛选，桌面端卡片悬停快捷置顶/星标。
- **实时只读 Git 变更面板 & `@` 文件补全**：右侧「文件」页签内置只读 Git 分支与未提交文件审阅（语法着色 Unified Diff 弹窗、一键让 AI 审查/复制 Diff）；输入框支持 `@` 工作区文件模糊补全、剪贴板贴图与拖拽上传。
- **Swarm 协作总览 & 子任务钻取**：自动识别 `/swarm` 会话，实时展示目标、工作线、成员花名册与共享留言板；点击任意成员或右侧「子任务」卡片直接钻取子对话。
- **全文检索 & 对话内搜索**：支持 `Cmd/Ctrl+K` 全局全文检索弹窗（直连官方 SQLite `conversations_fts` 与本地会话）；会话内支持 `搜对话`（`Cmd/Ctrl+Shift+F`）关键词高亮、命中计数与自动展开更早历史记录；移动端锁屏/切回前台自动静默恢复当前活跃会话。

### 2. 多轮对话引擎 + 独立「旁路提问」工作台
- **基于本机 `agy acp` 无缝续聊**：继承你本机已登录的 `agy`（全量模型、思考强度、Skills、MCP、Rules 与 `agy usage` 实时双行额度概览）；在任意桌面会话底部发消息会自动携带上下文原地续聊，也可在设置中切换为「派单给桌面端」。
- **独立持久化「旁路提问」工作台（右侧第 4 页签「旁路」）**：顶部聊天下拉栏与输入框左侧双入口直达，支持多轮连续只读追问（不污染主会话历史、跨设备刷新持久同步），并支持单条/批量**「合并到主会话」**或「带入输入框微调」。
- **运行中「停止 + 发送」双按钮**：AI 输出期间可随时发下一条指令，在设置中自由选择「排队等待（回合结束自动续发）」或「立即插话（优雅中断后立刻发出）」。
- **快捷工作台（插件 / 技能 / Prompt 模板）与跨 AW 无缝接力**：自动扫描本机 `~/.gemini/config/plugins/` 与 `~/.gemini/config/skills/`，支持搜索、分类筛选、常用收藏与自定义 Prompt 模板一键填入；并通过中性共享目录 `~/.config/aw-shared/` 与 Codex AW 自动双向同步工作区书签、Bark 推送配置及 24 小时 TTL 原子会话交接包（Cross-AW Handoff）。

### 3. 精致阅读、多端自适应与 PWA 体验
- **双 UI 风格 × 5 套深浅配色 × 字体缩放**：提供「精工玻璃版 / 经典原版」双风格、`经典黑曜石 / 午夜玻璃 / 鎏金黄铜 / 澄空浅蓝 / 暖瓷奶油` 5 套配色、按设备独立记忆的 `85%–130%` 字体缩放与 Web Audio 程序化微音效。
- **富文本 Markdown & 便捷操作**：内置单遍代码语法高亮、GFM 告警卡片、任务列表、消息底部时间戳与跨天日期分割线、一键「导出 MD」、一键「全部折叠」思考步骤、点击侧边栏版本号弹窗查看完整「更新日志」。
- **iPhone / iPad 原生级 PWA**：全站 0 UI Emoji（统一矢量 SVG），内置本地自托管 `Inter` + `JetBrains Mono` 字体，针对手机竖屏/横屏、iPad 与桌面 6 档视口真实构图适配；支持相册/拍照发图、粘贴截图、可选 **iOS Bark** 长任务推送，以及自动探测可选桌面端插件（如 Obsidian Prism）的中文标题缓存。

---

## 环境要求（前置准备）

| 依赖项 | 要求 | 获取方式与官方地址 |
| :--- | :--- | :--- |
| **操作系统** | macOS 13+ 或 Linux (x86_64 / arm64) | macOS 原生支持 `launchd` 开机常驻；Linux 支持 `systemd --user` |
| **Node.js** | **>= 22.5.0**（必须，内置 `node:sqlite`） | 官方下载：[nodejs.org](https://nodejs.org/)；macOS 可用 [Homebrew](https://brew.sh/)：`brew install node` |
| **Git** | 任意现代版本 | macOS：`xcode-select --install`；Ubuntu/Debian：`sudo apt install git` |
| **Antigravity CLI (`agy`)** | 推荐安装并完成登录 | 宿主机安装并登录 `agy`，用于网页端新建对话、原地续聊、旁路提问与额度查询 |
| **Antigravity 桌面端** | 可选 | 若宿主机同时使用桌面端，自动开启 1:1 实时镜像、Swarm 总览与远程派单 |
| **Tailscale** | 可选（强烈推荐外出访问） | 官网下载：[tailscale.com/download](https://tailscale.com/download)（宿主机与手机登录同一账号即可公网加密直连） |
| **iOS Bark** | 可选（任务完成推送） | App Store：[Bark](https://apps.apple.com/app/bark-customed-notifications/id1403753865) |

> **零 `npm install`**：本项目服务端与前端均不依赖任何第三方 npm 包，克隆后可直接运行，无需科学上网拉依赖。

---

## 手动部署步骤

### 方式一：macOS 一键安装（推荐，30 秒搞定）

1. **确认 Node.js 版本 >= 22.5**：
   ```bash
   node -v
   # 若未安装或低于 v22.5.0，使用 Homebrew 安装：
   # brew install node
   ```
2. **克隆仓库并运行安装向导**：
   ```bash
   git clone https://github.com/cafeteaorme/Antigravity-AW.git ~/Antigravity-AW
   cd ~/Antigravity-AW
   ./scripts/install.sh
   ```
3. 安装脚本会自动完成：
   - 校验 Node.js `>= 22.5.0` 与 `agy` CLI；
   - 创建 `~/bin/agy-lan` 全局管理命令；
   - 设置访问口令（直接回车将自动生成 6 位随机口令，以 `scrypt` 加盐哈希保存在 `~/.config/antigravity-lan/config.json`）；
   - 写入全局桌面桥接 Hook（`~/.gemini/config/hooks.json`）；
   - 注册并启动 macOS `launchd` 开机常驻服务（默认端口 `8787`），打印局域网与 Tailscale 访问地址及终端二维码。
4. **（如终端提示找不到 `agy-lan`）将 `~/bin` 加入 PATH**：
   ```bash
   echo 'export PATH="$HOME/bin:$PATH"' >> ~/.zshrc
   source ~/.zshrc
   ```
5. **一键体检验收**：
   ```bash
   agy-lan doctor
   ```

### 方式二：Linux 部署（含 `systemd --user` 开机常驻）

1. **安装 Node.js >= 22.5**（若尚未安装，推荐通过 [nvm](https://github.com/nvm-sh/nvm) 或 [NodeSource](https://github.com/nodesource/distributions)）：
   ```bash
   curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
   source ~/.bashrc
   nvm install 22 && nvm use 22
   ```
2. **克隆并执行安装脚本**：
   ```bash
   git clone https://github.com/cafeteaorme/Antigravity-AW.git ~/Antigravity-AW
   cd ~/Antigravity-AW
   ./scripts/install.sh
   ```
   - 若系统启用了 `systemd --user`，脚本会自动生成 `~/.config/systemd/user/antigravity-lan.service` 并启动。
   - 如希望退出 SSH 会话后服务继续保持后台运行，执行一次：
     ```bash
     loginctl enable-linger "$USER"
     ```
   - 若在容器或无 `systemd` 环境下运行，可直接前台或后台启动：
     ```bash
     AGY_LAN_INIT_PIN="123456" AGY_LAN_PORT=8787 node server/index.mjs
     ```

### 方式三：无人值守 / 脚本化一键部署

适用于脚本自动化或 AI Agent 直接执行（不会卡在交互式口令提示）：

```bash
git clone https://github.com/cafeteaorme/Antigravity-AW.git ~/Antigravity-AW
cd ~/Antigravity-AW
AGY_LAN_INIT_PIN="请替换为你的口令" ./scripts/install.sh --yes
~/bin/agy-lan doctor
```

> 不传 `AGY_LAN_INIT_PIN` 时，`--yes` 模式会自动生成一个 6 位随机口令并输出到终端一次。

---

## iPhone / iPad 添加为独立 PWA App

1. 确保手机与宿主机处于**同一局域网 Wi-Fi**，或双端已登录同一 **Tailscale** 账号。
2. 在宿主机运行 `agy-lan qr` 查看访问地址（例如 `http://192.168.x.x:8787/` 或 `http://100.x.y.z:8787/`）。
3. 在手机 **Safari** 中打开该地址，输入访问口令解锁（单设备登录默认保持 **365 天**，HTTPS 反代自动启用 `Secure`）。
4. 点击 Safari 底部 **分享按钮 → 添加到主屏幕**，即可获得无地址栏的全屏原生感 PWA 工作台。
5. （可选）点击侧边栏左下角 **设置**，填入 **iOS Bark 推送链接**并点「测试 Bark」，长任务完成或触发手动审批时手机即刻收到通知。

---

## 常用运维命令（`agy-lan`）

```bash
agy-lan doctor            # 全链路自检（Node/sqlite、agy、配置与权限、Hook、守护 PATH、Tailscale 与 /api/health）
agy-lan doctor --fix      # 自动修复配置权限(0600)、补装 Hook、刷新守护 PATH 并安全重启服务
agy-lan status            # 查看服务健康状态与局域网 / Tailscale 地址
agy-lan qr                # 打印访问地址（已装 qrencode 或 python qrcode 时输出终端二维码）
agy-lan start             # 启动常驻守护进程（macOS launchd / Linux systemd --user）
agy-lan restart           # 完整卸载重装并热重启服务（更新代码、端口或 Node 路径后使用）
agy-lan stop              # 停止后台服务
agy-lan logs              # 实时查看 stdout / stderr 日志
agy-lan reset-pin         # 重新设置登录访问口令（支持 AGY_LAN_NEW_PIN 非交互修改）
agy-lan install-hook      # 写入全局桌面桥接 Hook（~/.gemini/config/hooks.json）
agy-lan register-desktop  # 在桌面端 Antigravity 内手动刷新一次桥接状态
agy-lan uninstall-daemon  # 卸载开机自启守护进程
node --test tests/core.test.mjs  # 运行零外部依赖核心单测套件
```

---

## 环境变量与本地数据隔离

| 项目 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AGY_LAN_PORT` | `8787` | HTTP / SSE 监听端口 |
| `AGY_LAN_HOST` | `0.0.0.0` | 监听地址（`0.0.0.0` 同时监听局域网与 Tailscale） |
| `AGY_LAN_INIT_PIN` | 随机 6 位 | 首次初始化 `config.json` 时的初始访问口令 |
| `AGY_LAN_CONFIG_DIR` | `~/.config/antigravity-lan` | 自定义配置与数据目录（支持多开实例） |
| `AW_SHARED_DIR` | `~/.config/aw-shared` | 跨 AW（Antigravity / Codex）中性共享目录（同步书签、Bark 配置与 `handoffs/` 原子交接包） |
| `AGY_BIN` | 自动探测 | 手动指定 `agy` 可执行文件路径 |
| `~/.config/antigravity-lan/config.json` | `0600` | 本地持久化配置（端口、口令 scrypt 哈希、工作区书签、Bark 配置） |
| `~/.config/antigravity-lan/auth-sessions.json` | `0600` | 已登录设备表（仅存 SHA-256 哈希，支持网页端一键踢出其他设备） |
| `~/.config/antigravity-lan/btw-threads/` | `0700` | 按会话 ID 持久化的旁路提问多轮记录 |
| `~/.config/aw-shared/handoffs/` | `0700` | 跨 AW 原子交接包目录（24 小时自动 TTL 过期清理） |

---

## 安全说明

- **严禁裸露公网**：本工作台具备宿主机文件读写与命令执行能力，请仅在家庭/公司私有局域网或 **Tailscale / WireGuard** 等私有加密组网内访问；若经由 Nginx / Caddy 暴露 HTTPS，请务必叠加额外访问控制。
- **凭据与代码严格隔离**：所有口令哈希、设备令牌、Bark 链接与旁路记录均存于 `~/.config/antigravity-lan/`（`0600` 权限），不会写入代码目录。
- **设备丢失应急**：在任意已登录浏览器的「设置 → 已登录设备」一键踢出其他设备，或在宿主机执行 `agy-lan reset-pin` 修改口令。

---

## 常见问题（FAQ）

1. **提示 `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`？**
   - Node.js 版本低于 `22.5.0`。请升级至 Node 22 LTS（`>= 22.5`）或 Node 24 后重试。
2. **手机打不开局域网地址？**
   - 检查 macOS「系统设置 → 网络 → 防火墙」或 Linux `ufw` 是否放行了 `8787` 端口 / `node` 入站连接；部分路由器开启了「AP 隔离」会阻断局域网设备互访。外出或跨网段强烈建议双端安装 [Tailscale](https://tailscale.com/download) 访问 `100.x.y.z:8787`。
3. **「派单给桌面端」或同步置顶/重命名提示桥接离线？**
   - 桌面端重启后会刷新本地监听端口与 CSRF Token。运行过 `agy-lan install-hook` 后，只要在桌面端触发一次对话或工具调用，Hook 会自动静默续期；也可在桌面端终端执行 `agy-lan register-desktop`。
4. **如何升级到最新版本？**
   ```bash
   cd ~/Antigravity-AW
   git pull --ff-only
   agy-lan restart
   ```
   浏览器端会自动弹出底部轻量更新提示胶囊，点击即可平滑刷新至新版（如输入框有未发草稿或任务执行中会自动二次确认防丢）。

---

## 开源协议、第三方致谢与免责声明

- **开源协议**：本项目采用 [MIT License](./LICENSE) 开源。
- **第三方资源致谢**：内置自托管 **Inter** 与 **JetBrains Mono** 字体（SIL Open Font License 1.1）及 **Lucide Icons** 风格 SVG 图标路径（ISC License），完整版权原文见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- **免责声明**：本项目是基于公开 `agy` CLI、Agent Client Protocol（ACP）及本地会话索引构建的非官方内网工作台工具，与 Google 无隶属或背书关系。
