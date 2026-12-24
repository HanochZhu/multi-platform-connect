# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

局域网跨平台测试 MCP 工具。每台要测的机器运行一个设备 Agent，负责截屏和执行命令；控制机运行 MCP 服务，让 Cursor 等环境里的 Agent 发现设备、选择目标、截屏并跑命令。

## 架构

```
Cursor / Agent
      │ stdio
      ▼
 MCP 服务（控制机）  ── LAN ──►  设备 Agent（macOS / Linux / Windows）
      │                              │
      └──── mDNS + UDP 广播发现 ──────┘
```

- 控制机启动 MCP 时会自动拉起本机 Agent，当前这台机器可以直接测。
- 其他机器需要单独安装并启动设备 Agent，并与控制机使用同一份共享 token。
- Agent 默认监听 TCP `17890`，发现广播使用 UDP `17891`。

## 环境要求

- Node.js 20 或更高版本
- 各设备在同一局域网，并能互相访问 Agent 端口
- 截屏依赖：
  - macOS：系统自带 `screencapture`；需要给终端或 Node 打开「屏幕录制」权限
  - Linux：安装 `grim`、`gnome-screenshot`、`scrot` 或 ImageMagick 的 `import` 之一
  - Windows：系统自带 PowerShell

## 安装设备 Agent

在每一台需要被测试的机器上执行下面步骤。控制机如果只通过 MCP 使用本机，可以跳过单独启动 Agent。

### 1. 获取代码并安装依赖

```bash
git clone git@github.com:HanochZhu/multi-platform-connect.git
cd multi-platform-connect
npm install
```

Windows PowerShell 同样使用上述命令。若使用 HTTPS：

```bash
git clone https://github.com/HanochZhu/multi-platform-connect.git
```

### 2. 同步共享 token

设备之间用同一份 token 鉴权。第一次运行时，每台机器会在 `~/.multi-platform-connect/config.json` 生成自己的 token，所以其他机器必须改成控制机的 token。

在控制机上查看 token：

```bash
npx tsx src/cli.ts token
```

在目标机器上任选一种方式写入同一份 token。

临时生效（当前终端）：

```bash
# macOS / Linux
export MPC_TOKEN='粘贴控制机上的 token'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "粘贴控制机上的 token"
```

长期生效：编辑 `~/.multi-platform-connect/config.json`，把 `token` 改成控制机的值。Windows 路径是 `%USERPROFILE%\.multi-platform-connect\config.json`。

也可以先在目标机器跑一次任意命令生成配置文件，再改其中的 `token`。

### 3. 启动 Agent

保持这个进程运行，MCP 才能连上这台设备：

```bash
npx tsx src/cli.ts agent
```

或：

```bash
npm run agent
```

启动成功后会打印类似信息：

```text
device agent listening on 192.168.1.20:17890 (hostname)
token: ...
lan: http://192.168.1.20:17890
Keep this process running so the MCP server can reach this device.
```

常用参数：

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| 参数 / 环境变量 | 作用 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | Agent HTTP 端口，默认 `17890` |
| `--name` / `MPC_DEVICE_NAME` | 对外展示的设备名 |
| `--host` | 监听地址，默认 `0.0.0.0` |
| `MPC_TOKEN` | 覆盖共享 token |

### 4. 放行局域网端口

确保控制机能访问目标机器的：

- TCP `17890`：Agent HTTP 接口
- UDP `17891`：局域网发现广播
- mDNS（UDP `5353`）：设备自动发现

如果系统防火墙拦截 Node.js，请允许入站访问上述端口。

### 5. 确认 Agent 已就绪

在目标机器本机检查健康状态：

```bash
curl http://127.0.0.1:17890/health
```

在控制机上列出已发现设备：

```bash
npx tsx src/cli.ts devices
```

返回结果里应能看到目标设备，且 `authorized` 为 `true`。若设备在线但 `authorized` 为 `false`，说明两边 token 不一致。

### 6. 发现失败时手动登记

mDNS 或广播被网络隔离时，在控制机上登记目标地址：

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

也可以设置环境变量 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`。

## 在控制机启动 MCP

项目已包含 `.cursor/mcp.json`。在 Cursor 中打开本仓库并启用该 MCP 后，Agent 即可调用设备能力。

也可以手动启动：

```bash
npx tsx src/cli.ts mcp
```

MCP 启动时会自动运行本机 Agent。若本机已经单独启动了 Agent，端口占用时会复用现有进程。若希望 MCP 不拉起本机 Agent，设置 `MPC_NO_LOCAL_AGENT=1`。

## Agent 可用的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `list_devices` | 列出局域网设备，含系统、架构、地址、在线状态和能力 |
| `get_device` | 查看单台设备详情 |
| `select_device` | 选定后续测试设备 |
| `get_selected_device` | 查看当前选中的设备 |
| `screenshot` | 截取目标设备屏幕并返回图片 |
| `run_command` | 在目标设备执行命令，返回命令参数、stdout、stderr、退出码和耗时 |

多台设备同时在线时，先 `list_devices`，再 `select_device`。只有一台可用设备时，截屏和命令会落到那一台。

## 常用命令

```bash
npx tsx src/cli.ts mcp                      # 启动 MCP
npx tsx src/cli.ts agent                    # 启动设备 Agent
npx tsx src/cli.ts devices                  # 列出局域网设备
npx tsx src/cli.ts token                    # 打印共享 token
npx tsx src/cli.ts peer add <host:port>     # 手动登记设备
npm test                                    # 运行测试
npm run typecheck                           # 类型检查
```
