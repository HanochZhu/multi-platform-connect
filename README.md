# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

LAN MCP toolkit for cross-platform testing. Each machine under test runs a device agent that captures screenshots and executes commands. The control machine runs the MCP server so an agent in Cursor or a similar environment can discover devices, pick a target, take screenshots, and run commands.

## Architecture

```
Cursor / Agent
      │ stdio
      ▼
 MCP server (control machine)  ── LAN ──►  Device agent (macOS / Linux / Windows)
      │                                          │
      └──────── mDNS + UDP broadcast discovery ──┘
```

- Starting MCP on the control machine also starts the local agent, so that machine is ready to test immediately.
- Other machines need the device agent installed and started, and they must share the same token as the control machine.
- The agent listens on TCP `17890` by default. Discovery broadcasts use UDP `17891`.

## Requirements

- Node.js 20 or later
- All devices on the same LAN, with access to the agent port
- Screenshot dependencies:
  - macOS: built-in `screencapture`; grant Screen Recording permission to the terminal or Node
  - Linux: install one of `grim`, `gnome-screenshot`, `scrot`, or ImageMagick `import`
  - Windows: built-in PowerShell

## Install the device agent

Follow these steps on every machine that needs to be tested. If the control machine only uses MCP against itself, you can skip starting a separate agent there.

### 1. Clone the repo and install dependencies

```bash
git clone git@github.com:HanochZhu/multi-platform-connect.git
cd multi-platform-connect
npm install
```

The same commands work in Windows PowerShell. For HTTPS:

```bash
git clone https://github.com/HanochZhu/multi-platform-connect.git
```

### 2. Share the token

Devices authenticate with one shared token. On first run, each machine writes its own token to `~/.multi-platform-connect/config.json`, so every other machine must use the control machine token.

Print the token on the control machine:

```bash
npx tsx src/cli.ts token
```

On the target machine, set that same token in one of these ways.

Current terminal only:

```bash
# macOS / Linux
export MPC_TOKEN='paste-the-control-machine-token'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "paste-the-control-machine-token"
```

Persistent: edit `~/.multi-platform-connect/config.json` and set `token` to the control machine value. On Windows the path is `%USERPROFILE%\.multi-platform-connect\config.json`.

You can also run any command once on the target machine to generate the config file, then edit `token`.

### 3. Start the agent

Keep this process running so MCP can reach the device:

```bash
npx tsx src/cli.ts agent
```

or:

```bash
npm run agent
```

A successful start prints output similar to:

```text
device agent listening on 192.168.1.20:17890 (hostname)
token: ...
lan: http://192.168.1.20:17890
Keep this process running so the MCP server can reach this device.
```

Common options:

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| Flag / environment variable | Purpose |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | Agent HTTP port, default `17890` |
| `--name` / `MPC_DEVICE_NAME` | Advertised device name |
| `--host` | Listen address, default `0.0.0.0` |
| `MPC_TOKEN` | Override the shared token |

### 4. Open LAN ports

Make sure the control machine can reach the target machine on:

- TCP `17890`: agent HTTP API
- UDP `17891`: LAN discovery broadcast
- mDNS (UDP `5353`): automatic device discovery

If the system firewall blocks Node.js, allow inbound access to these ports.

### 5. Confirm the agent is ready

Check health on the target machine:

```bash
curl http://127.0.0.1:17890/health
```

List discovered devices on the control machine:

```bash
npx tsx src/cli.ts devices
```

The target device should appear with `authorized` set to `true`. If the device is online but `authorized` is `false`, the tokens do not match.

### 6. Register a device manually if discovery fails

If mDNS or broadcast is blocked, register the target address on the control machine:

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

You can also set `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`.

## Start MCP on the control machine

This repo includes `.cursor/mcp.json`. Open the project in Cursor and enable that MCP server so the agent can call device tools.

You can also start it manually:

```bash
npx tsx src/cli.ts mcp
```

MCP starts the local agent automatically. If an agent is already running on that machine, MCP reuses the existing process when the port is taken. Set `MPC_NO_LOCAL_AGENT=1` if MCP should skip starting the local agent.

## MCP tools available to the agent

| Tool | Purpose |
| --- | --- |
| `list_devices` | List LAN devices with OS, architecture, addresses, online status, and capabilities |
| `get_device` | Show details for one device |
| `select_device` | Choose the device for later tests |
| `get_selected_device` | Show the currently selected device |
| `screenshot` | Capture the target device screen and return the image |
| `run_command` | Run a command on the target device and return the command parameters, stdout, stderr, exit code, and duration |

When more than one device is online, call `list_devices`, then `select_device`. If only one device is available, screenshots and commands go to that device.

## Common commands

```bash
npx tsx src/cli.ts mcp                      # Start MCP
npx tsx src/cli.ts agent                    # Start the device agent
npx tsx src/cli.ts devices                  # List LAN devices
npx tsx src/cli.ts token                    # Print the shared token
npx tsx src/cli.ts peer add <host:port>     # Register a device manually
npm test                                    # Run tests
npm run typecheck                           # Type-check
```
