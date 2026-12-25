# multi-platform-connect

简称：`mpc`

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## 一句话安装（发给 Agent）

把下面这句话发给 Cursor 或其他 Agent：

```text
请安装 multi-platform-connect。仓库地址是 https://github.com/HanochZhu/multi-platform-connect 。请确认本机已安装 Node.js 20 或更高版本，克隆仓库后严格按照 `.cursor/skills/install-multi-platform-connect/SKILL.md` 完成依赖安装、MCP 配置、本机 peer 启动和设备验证。两台机器第一次连接不需要共享 token，目标机器只需给出提示。完成后告诉我安装目录、本机局域网地址和端口 17890。
```

仓库克隆完成后，Agent 应按该 skill 执行安装。

局域网跨平台测试 MCP 工具。每台机器都是平权节点：既能控制其他设备，也能被其他设备控制。每个节点都可以截屏、执行命令、接受键鼠操作。任意一台机器都可以启动 MCP 服务，让 Cursor 等环境里的 Agent 发现节点、选择目标并操作它。

## 架构

![每台机器都是平权节点](docs/images/architecture.png)

- 每台机器运行同一套节点进程，没有单独的控制机。
- 节点会接受其他设备的控制，也可以发现并操作其他节点。
- 任意一台机器都可以启动 MCP。启动 MCP 时会同时拉起本机节点。
- 节点默认监听 TCP `17890`，发现广播使用 UDP `17891`。

## 使用演示

下面用同一局域网里的两台机器演示：`lab-mac`（`192.168.1.20`）和 `lab-linux`（`192.168.1.21`）。配对完成后，任意一台都可以控制另一台。

![两台机器上的使用流程](docs/images/usage-flow.png)

### 1. 在每台机器上启动节点

两台机器都执行：

```bash
npx mpc agent
```

启动成功后会打印类似 `http://192.168.1.20:17890` 的局域网地址。保持这个进程运行。

### 2. 检查健康状态并列出设备

在 `lab-mac` 上执行：

```bash
curl http://127.0.0.1:17890/health
npx mpc devices
```

健康检查返回 `{"ok":true}`。设备列表里应能看到本机和 `lab-linux`。第一次连接完成后，`lab-linux` 的 `"authorized"` 为 `true`。

```json
{
  "id": "7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44",
  "name": "lab-linux",
  "platform": "linux",
  "host": "192.168.1.21",
  "port": 17890,
  "online": true,
  "authorized": true
}
```

默认 `all` 模式下，`lab-linux` 会打印首次连接提示，并记住 `lab-mac`：

```text
first connection from lab-mac (...); allowing without token verification
```

![两台节点的首次连接](docs/images/pairing.png)

### 3. 执行命令并截屏

使用 `npx mpc devices` 返回的 `id`：

```bash
npx mpc exec --device 7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44 -- uname -a
npx mpc screenshot --device 7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44 --out lab-linux.png
```

`exec` 返回远端命令、stdout、stderr 和退出码。`screenshot` 写出 PNG，并打印图片尺寸和路径。在 `lab-linux` 上也可以用同样方式操作 `lab-mac`。

### 4. 让 Cursor 操作另一台机器

在 `lab-mac` 上用 Cursor 打开本仓库，并启用 `mpc` MCP 服务。然后对 Agent 说：

```text
列出局域网设备，在 lab-linux 上执行 uname -a，并截取它的屏幕。
```

Agent 会先调用 `list_devices`，再用 `lab-linux` 的设备 id 调用 `run_command` 和 `computer_observe`。

![让 Cursor 操作另一台机器](docs/images/agent-control.png)

### 5. 用白名单验证码配对

如果被访问机器使用白名单模式：

```bash
npx mpc access whitelist
```

第一次连接时，两台机器会显示同一个 6 位验证码。在被访问端确认：

```bash
npx mpc pair pending
npx mpc pair confirm 042681
```

确认成功之前，`npx mpc devices` 里该节点的 `"authorized"` 为 `false`。

## 环境要求

- Node.js 20 或更高版本
- 各设备在同一局域网，并能互相访问对方的节点端口
- 截屏和键鼠控制优先使用随包装好的 `agent-desktop`。macOS 需要给终端或 Node 打开「屏幕录制」和「辅助功能」权限。
- `agent-desktop` 不可用时的回退：
  - 截屏：macOS 使用 `screencapture`；Linux 安装 `grim`、`gnome-screenshot`、`scrot` 或 ImageMagick 的 `import`；Windows 使用 PowerShell
  - 键鼠：macOS 需要「辅助功能」；Linux 安装 `xdotool`；Windows 使用 PowerShell

## 安装节点

每一台要加入局域网的机器都按下面步骤操作。各机器的安装和启动方式相同。

### 1. 获取代码并安装依赖

把本文最前面的[一句话安装](#一句话安装发给-agent)发给 Cursor 或其他 Agent。克隆完成后，Agent 按 `.cursor/skills/install-multi-platform-connect/SKILL.md` 执行。`npm install` 之后，在仓库根目录用 `npx mpc` 运行命令。

启动 `npx mpc agent` 或 `npx mpc mcp` 时，会检查 GitHub 上的 `package.json` 版本。若远端版本更新，就拉取最新代码，必要时安装依赖并重启。拉取前工作区需要保持干净。设置 `MPC_NO_AUTO_UPDATE=1` 可跳过检查，也可以运行 `npx mpc update` 立即检查。

### 2. 启动节点

保持这个进程运行，其他节点才能连上这台设备，这台设备也才能控制其他设备：

```bash
npx mpc agent
```

或：

```bash
npm run agent
```

启动成功后会打印类似信息：

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
The first connection from another LAN peer is allowed after a prompt; no shared token is required.
Keep this process running so other peers can reach this device.
```

常用参数：

```bash
npx mpc agent --port 17890 --name lab-mac
```

| 参数 / 环境变量 | 作用 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | 节点 HTTP 端口，默认 `17890` |
| `--name` / `MPC_DEVICE_NAME` | 对外展示的设备名 |
| `--host` | 监听地址，默认 `0.0.0.0` |
| `MPC_TOKEN` | 覆盖本机 token |

两台机器第一次连接时，不需要手动同步 token。之后的请求使用首次连接时交换的 token。

接入方式由 `~/.multi-platform-connect/config.json` 里的 `accessMode` 控制：

- `all`（默认）：允许全部接入。目标节点提示有新设备接入，然后记住这台设备。
- `whitelist`：只允许白名单中的设备接入。第一次连接时，访问端和被访问端都会显示同一个 6 位验证码。在被访问端执行 `npx mpc pair confirm <code>` 确认后，对方才会加入白名单。

```bash
npx mpc access              # 查看当前模式
npx mpc access all          # 允许全部接入
npx mpc access whitelist    # 改为白名单接入
npx mpc whitelist           # 查看白名单设备
npx mpc pair pending        # 查看待确认验证码
npx mpc pair confirm 042681
```

### 3. 放行局域网端口

确保每个节点都能访问其他节点的：

- TCP `17890`：节点 HTTP 接口
- UDP `17891`：局域网发现广播
- mDNS（UDP `5353`）：设备自动发现

如果系统防火墙拦截 Node.js，请允许入站访问上述端口。

### 4. 确认节点已就绪

在本机检查健康状态：

```bash
curl http://127.0.0.1:17890/health
```

在任意一台机器上列出已发现节点：

```bash
npx mpc devices
```

返回结果里应能看到其他设备，且 `authorized` 为 `true`。`all` 模式下，第一次成功列出设备时会自动完成配对。`whitelist` 模式下，需要先在被访问端确认 6 位验证码。

任意一台机器也可以直接操作其他节点：

```bash
npx mpc screenshot --device <device-id> --out remote.png
npx mpc exec --device <device-id> -- uname -a
npx mpc shell --device <device-id>
```

### 5. 发现失败时手动登记

mDNS 或广播被网络隔离时，在本机登记对方地址：

```bash
npx mpc peer add 192.168.1.20:17890
```

也可以设置环境变量 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`。

## 在任意机器启动 MCP

项目已包含 `.cursor/mcp.json`。在任意一台机器上用 Cursor 打开本仓库并启用该 MCP 后，Agent 即可调用设备能力。

也可以手动启动：

```bash
npx mpc mcp
```

MCP 启动时会自动运行本机节点。若本机已经单独启动了节点，端口占用时会复用现有进程。若希望 MCP 不拉起本机节点，设置 `MPC_NO_LOCAL_AGENT=1`。

## Agent 可用的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `list_devices` | 列出局域网节点，含系统、架构、地址、在线状态、能力、当前选中节点和控制会话 |
| `get_device` | 查看单个节点详情 |
| `select_device` | 选定默认节点，并创建或复用控制会话 |
| `run_command` | 在 `deviceId` 或 `sessionId` 对应节点执行命令，返回命令参数、stdout、stderr、退出码和耗时。默认使用该会话记住的 cwd 和 env |
| `job` | 管理后台任务，`action` 为 `start`、`status`、`list`、`logs`、`wait`、`stop`、`stdin` 或 `events`。`wait` 即使任务仍在跑，也会带回当前状态和最新日志 |
| `shell` | 保持一条持久远端 shell，`action` 为 `status`、`cd`、`env`、`exec` 或 `stdin` |
| `file` | 读写、检索和传输文件，`action` 为 `read`、`list`、`write`、`glob`、`grep`、`upload` 或 `download` |
| `process` | 列出或结束进程，`action` 为 `list` 或 `kill` |
| `workspace` | 查找已有 checkout、检查仓库、准备独立 worktree、按 SHA 核对产物、查看占用，或一次准备可编译路径。`action` 为 `discover`、`inspect`、`ensure`、`artifacts`、`occupancy` 或 `prepare` |
| `computer_observe` | 截取远端屏幕，并返回图片、显示尺寸、光标位置、窗口列表和可点击的无障碍引用 |
| `computer_move` | 移动目标节点的鼠标 |
| `computer_click` | 在目标节点点击 |
| `computer_drag` | 在目标节点拖拽 |
| `computer_scroll` | 在目标节点滚动 |
| `computer_type` | 在目标节点输入文字 |
| `computer_key` | 在目标节点按键或快捷键 |

每一次控制对话都用 `sessionId` 区分。先 `list_devices`，后续工具可以直接传 `deviceId`。MCP 进程会为每台设备创建或复用一条控制会话，并在该 MCP 进程存活期间一直保留。需要时仍可用 `select_device` 拿到 `sessionId` 再显式传入。同一台机器可以同时有多条控制会话：`list_devices` 会显示谁占用了会话、各自有哪些任务。任务和持久 shell 按会话隔离。键鼠仍然独占，另一条对话要等占用方释放输入或会话过期。

命令行可以用 `npx mpc shell --device <id>` 在本机保持一个进程和一条控制会话。之后对该设备的 `exec`、`job` 和文件命令都会走这条会话。长任务用 `job start` 启动后，用 `job wait` 或 `job logs --tail 2000` 查看。`wait` 超时后仍会返回当前状态和最新日志。

## 常用命令

```bash
npx mpc mcp                      # 在本节点启动 MCP
npx mpc agent                    # 启动平权局域网节点
npx mpc devices                  # 列出局域网节点
npx mpc screenshot --device <id> # 截取某个节点屏幕
npx mpc exec --device <id> -- uname -a
npx mpc shell --device <id>      # 保持一条控制会话，供后续 CLI 命令复用
npx mpc job start --device <id> -- npm test
npx mpc job logs --device <id> --id <jobId> --tail 2000
npx mpc get --device <id> --remote artifacts --local ./artifacts
npx mpc token                    # 打印本机 token
npx mpc peer add <host:port>     # 手动登记节点
npx mpc access whitelist         # 改为白名单接入
npx mpc pair confirm <code>      # 确认首次连接验证码
npx mpc update                   # 若 GitHub 有更新版本则拉取最新代码
npm test                                    # 运行测试
npm run typecheck                           # 类型检查
```
