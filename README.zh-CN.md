# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## 一句话安装（发给 Agent）

把下面这句话发给 Cursor 或其他 Agent：

```text
请安装 multi-platform-connect，供你做局域网跨平台测试。仓库地址是 https://github.com/HanochZhu/multi-platform-connect 。请确认本机已安装 Node.js 20 或更高版本，然后克隆仓库并执行 npm install；把当前环境的 MCP 配置为在该仓库目录运行 `npx tsx src/cli.ts mcp`；启动本机 peer。若我提供了共享 token，把它写入 `~/.multi-platform-connect/config.json` 或环境变量 `MPC_TOKEN`；若没有提供，先用本机生成的 token，并把它发给我，方便其他设备加入。完成后告诉我安装目录、token、本机局域网地址和端口 17890，以及你接下来如何用 list_devices、screenshot、run_command 和键鼠工具操作设备。macOS 上请提醒我给终端或 Node 打开屏幕录制和辅助功能权限。
```

局域网跨平台测试 MCP 工具。每台机器都是平权节点：既能控制其他设备，也能被其他设备控制。每个节点都可以截屏、执行命令、接受键鼠操作。任意一台机器都可以启动 MCP 服务，让 Cursor 等环境里的 Agent 发现节点、选择目标并操作它。

## 架构

```
Cursor / Agent                         Cursor / Agent
      │ stdio                                │ stdio
      ▼                                      ▼
 节点 A（MCP + 局域网节点）  ◄──── LAN ────►  节点 B（MCP + 局域网节点）
      │                                      │
      └──────── mDNS + UDP 广播发现 ─────────┘
```

- 每台机器运行同一套节点进程，没有单独的控制机。
- 节点会接受其他设备的控制，也可以发现并操作其他节点。
- 任意一台机器都可以启动 MCP。启动 MCP 时会同时拉起本机节点。
- 节点默认监听 TCP `17890`，发现广播使用 UDP `17891`。

## 环境要求

- Node.js 20 或更高版本
- 各设备在同一局域网，并能互相访问对方的节点端口
- 截屏依赖：
  - macOS：系统自带 `screencapture`；需要给终端或 Node 打开「屏幕录制」权限
  - Linux：安装 `grim`、`gnome-screenshot`、`scrot` 或 ImageMagick 的 `import` 之一
  - Windows：系统自带 PowerShell
- 键鼠控制依赖：
  - macOS：给终端或 Node 打开「辅助功能」权限
  - Linux：安装 `xdotool`
  - Windows：系统自带 PowerShell

## 安装节点

每一台要加入局域网的机器都按下面步骤操作。各机器的安装和启动方式相同。

### 1. 获取代码并安装依赖

把本文最前面的[一句话安装](#一句话安装发给-agent)发给 Cursor 或其他 Agent。

### 2. 同步共享 token

节点之间用同一份 token 鉴权。第一次运行时，每台机器会在 `~/.multi-platform-connect/config.json` 生成自己的 token，所以所有机器必须改成同一份 token。

在任意一台已经持有共享 token 的机器上查看：

```bash
npx tsx src/cli.ts token
```

在其他机器上任选一种方式写入同一份 token。

临时生效（当前终端）：

```bash
# macOS / Linux
export MPC_TOKEN='粘贴共享 token'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "粘贴共享 token"
```

长期生效：编辑 `~/.multi-platform-connect/config.json`，把 `token` 改成共享值。Windows 路径是 `%USERPROFILE%\.multi-platform-connect\config.json`。

也可以先在机器上跑一次任意命令生成配置文件，再改其中的 `token`。

### 3. 启动节点

保持这个进程运行，其他节点才能连上这台设备，这台设备也才能控制其他设备：

```bash
npx tsx src/cli.ts agent
```

或：

```bash
npm run agent
```

启动成功后会打印类似信息：

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
token: ...
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
Keep this process running so other peers can reach this device.
```

常用参数：

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| 参数 / 环境变量 | 作用 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | 节点 HTTP 端口，默认 `17890` |
| `--name` / `MPC_DEVICE_NAME` | 对外展示的设备名 |
| `--host` | 监听地址，默认 `0.0.0.0` |
| `MPC_TOKEN` | 覆盖共享 token |

### 4. 放行局域网端口

确保每个节点都能访问其他节点的：

- TCP `17890`：节点 HTTP 接口
- UDP `17891`：局域网发现广播
- mDNS（UDP `5353`）：设备自动发现

如果系统防火墙拦截 Node.js，请允许入站访问上述端口。

### 5. 确认节点已就绪

在本机检查健康状态：

```bash
curl http://127.0.0.1:17890/health
```

在任意一台机器上列出已发现节点：

```bash
npx tsx src/cli.ts devices
```

返回结果里应能看到其他设备，且 `authorized` 为 `true`。若设备在线但 `authorized` 为 `false`，说明两边 token 不一致。

任意一台机器也可以直接操作其他节点：

```bash
npx tsx src/cli.ts screenshot --device <device-id> --out remote.png
npx tsx src/cli.ts exec --device <device-id> -- uname -a
```

### 6. 发现失败时手动登记

mDNS 或广播被网络隔离时，在本机登记对方地址：

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

也可以设置环境变量 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`。

## 在任意机器启动 MCP

项目已包含 `.cursor/mcp.json`。在任意一台机器上用 Cursor 打开本仓库并启用该 MCP 后，Agent 即可调用设备能力。

也可以手动启动：

```bash
npx tsx src/cli.ts mcp
```

MCP 启动时会自动运行本机节点。若本机已经单独启动了节点，端口占用时会复用现有进程。若希望 MCP 不拉起本机节点，设置 `MPC_NO_LOCAL_AGENT=1`。

## Agent 可用的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `list_devices` | 列出局域网节点，含系统、架构、地址、在线状态和能力 |
| `get_device` | 查看单个节点详情 |
| `select_device` | 选定后续测试节点 |
| `get_selected_device` | 查看当前选中的节点 |
| `screenshot` | 截取目标节点屏幕并返回图片 |
| `run_command` | 在目标节点执行命令，返回命令参数、stdout、stderr、退出码和耗时 |
| `computer_observe` | 截取远端屏幕，并返回显示尺寸和光标位置 |
| `computer_move` | 移动目标节点鼠标 |
| `computer_click` | 在目标节点点击 |
| `computer_drag` | 在目标节点拖拽 |
| `computer_scroll` | 在目标节点滚动 |
| `computer_type` | 在目标节点输入文字 |
| `computer_key` | 在目标节点按键或快捷键 |

多个节点同时在线时，先 `list_devices`，再 `select_device`。只有一个可用节点时，截屏、命令和键鼠操作会落到那一台。

## 常用命令

```bash
npx tsx src/cli.ts mcp                      # 在本节点启动 MCP
npx tsx src/cli.ts agent                    # 启动平权局域网节点
npx tsx src/cli.ts devices                  # 列出局域网节点
npx tsx src/cli.ts screenshot --device <id> # 截取某个节点屏幕
npx tsx src/cli.ts exec --device <id> -- uname -a
npx tsx src/cli.ts token                    # 打印共享 token
npx tsx src/cli.ts peer add <host:port>     # 手动登记节点
npm test                                    # 运行测试
npm run typecheck                           # 类型检查
```
