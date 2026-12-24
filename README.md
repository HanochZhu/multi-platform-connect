# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## One-line install for agents

Paste this sentence to Cursor or another agent:

```text
Install multi-platform-connect from https://github.com/HanochZhu/multi-platform-connect for LAN cross-platform testing: confirm Node.js 20+, clone the repo, run npm install, configure MCP to run `npx tsx src/cli.ts mcp` in that repo, start the local peer, write any shared token I provide into `~/.multi-platform-connect/config.json` or `MPC_TOKEN`, and if I do not provide a token, generate one and send it back to me; then report the install path, token, LAN address, port 17890, and how you will use list_devices, screenshot, run_command, and computer-use tools. On macOS, remind me to grant Screen Recording and Accessibility permissions to the terminal or Node.
```

LAN MCP toolkit for cross-platform testing. Every machine is an equal peer: it can control other devices, and other devices can control it. Each peer captures screenshots, runs commands, and accepts computer-use actions. Any machine can also start the MCP server so Cursor or a similar agent can discover peers, pick a target, and operate it.

## Architecture

```
Cursor / Agent                         Cursor / Agent
      │ stdio                                │ stdio
      ▼                                      ▼
 Peer A (MCP + LAN node)  ◄──── LAN ────►  Peer B (MCP + LAN node)
      │                                      │
      └──────── mDNS + UDP broadcast ────────┘
```

- Every machine runs the same peer process. There is no dedicated control machine.
- A peer listens for incoming control, and it can discover and operate every other peer.
- MCP can be started on any machine. Starting MCP also starts the local peer.
- Peers listen on TCP `17890` by default. Discovery broadcasts use UDP `17891`.

## Requirements

- Node.js 20 or later
- All devices on the same LAN, with access to each other's peer port
- Screenshot dependencies:
  - macOS: built-in `screencapture`; grant Screen Recording permission to the terminal or Node
  - Linux: install one of `grim`, `gnome-screenshot`, `scrot`, or ImageMagick `import`
  - Windows: built-in PowerShell
- Computer-use dependencies:
  - macOS: grant Accessibility permission to the terminal or Node
  - Linux: install `xdotool`
  - Windows: built-in PowerShell

## Install a peer

Follow these steps on every machine that should join the LAN. Each machine uses the same install and start flow.

### 1. Clone the repo and install dependencies

Paste the [one-line install for agents](#one-line-install-for-agents) at the top of this README to Cursor or another agent.

### 2. Share the token

Peers authenticate with one shared token. On first run, each machine writes its own token to `~/.multi-platform-connect/config.json`, so every machine must use the same token.

Print the token on any machine that already has the shared value:

```bash
npx tsx src/cli.ts token
```

On every other machine, set that same token in one of these ways.

Current terminal only:

```bash
# macOS / Linux
export MPC_TOKEN='paste-the-shared-token'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "paste-the-shared-token"
```

Persistent: edit `~/.multi-platform-connect/config.json` and set `token` to the shared value. On Windows the path is `%USERPROFILE%\.multi-platform-connect\config.json`.

You can also run any command once on a machine to generate the config file, then edit `token`.

### 3. Start the peer

Keep this process running so other peers can reach this device, and so this device can control the others:

```bash
npx tsx src/cli.ts agent
```

or:

```bash
npm run agent
```

A successful start prints output similar to:

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
token: ...
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
Keep this process running so other peers can reach this device.
```

Common options:

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| Flag / environment variable | Purpose |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | Peer HTTP port, default `17890` |
| `--name` / `MPC_DEVICE_NAME` | Advertised device name |
| `--host` | Listen address, default `0.0.0.0` |
| `MPC_TOKEN` | Override the shared token |

### 4. Open LAN ports

Make sure every peer can reach every other peer on:

- TCP `17890`: peer HTTP API
- UDP `17891`: LAN discovery broadcast
- mDNS (UDP `5353`): automatic device discovery

If the system firewall blocks Node.js, allow inbound access to these ports.

### 5. Confirm the peer is ready

Check health on the local machine:

```bash
curl http://127.0.0.1:17890/health
```

List discovered peers from any machine:

```bash
npx tsx src/cli.ts devices
```

The other devices should appear with `authorized` set to `true`. If a device is online but `authorized` is `false`, the tokens do not match.

From any machine you can also operate another peer:

```bash
npx tsx src/cli.ts screenshot --device <device-id> --out remote.png
npx tsx src/cli.ts exec --device <device-id> -- uname -a
```

### 6. Register a peer manually if discovery fails

If mDNS or broadcast is blocked, register the other address on this machine:

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

You can also set `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`.

## Start MCP on any machine

This repo includes `.cursor/mcp.json`. Open the project in Cursor on any machine and enable that MCP server so the agent can call device tools.

You can also start it manually:

```bash
npx tsx src/cli.ts mcp
```

MCP starts the local peer automatically. If a peer is already running on that machine, MCP reuses the existing process when the port is taken. Set `MPC_NO_LOCAL_AGENT=1` if MCP should skip starting the local peer.

## MCP tools available to the agent

| Tool | Purpose |
| --- | --- |
| `list_devices` | List LAN peers with OS, architecture, addresses, online status, and capabilities |
| `get_device` | Show details for one peer |
| `select_device` | Choose the peer for later tests |
| `get_selected_device` | Show the currently selected peer |
| `screenshot` | Capture the target peer screen and return the image |
| `run_command` | Run a command on the target peer and return the command parameters, stdout, stderr, exit code, and duration |
| `computer_observe` | Capture the remote screen and return display size plus cursor position |
| `computer_move` | Move the mouse on a peer |
| `computer_click` | Click on a peer |
| `computer_drag` | Drag on a peer |
| `computer_scroll` | Scroll on a peer |
| `computer_type` | Type text on a peer |
| `computer_key` | Press a key or shortcut on a peer |

When more than one peer is online, call `list_devices`, then `select_device`. If only one peer is available, screenshots, commands, and computer-use actions go to that peer.

## Common commands

```bash
npx tsx src/cli.ts mcp                      # Start MCP on this peer
npx tsx src/cli.ts agent                    # Start an equal LAN peer
npx tsx src/cli.ts devices                  # List LAN peers
npx tsx src/cli.ts screenshot --device <id> # Capture a peer screen
npx tsx src/cli.ts exec --device <id> -- uname -a
npx tsx src/cli.ts token                    # Print the shared token
npx tsx src/cli.ts peer add <host:port>     # Register a peer manually
npm test                                    # Run tests
npm run typecheck                           # Type-check
```
