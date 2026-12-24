# multi-platform-connect

Short name: `mpc`

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## One-line install for agents

Paste this sentence to Cursor or another agent:

```text
Install multi-platform-connect from https://github.com/HanochZhu/multi-platform-connect. Confirm Node.js 20+, clone the repo, then follow `.cursor/skills/install-multi-platform-connect/SKILL.md` to install dependencies, configure MCP, start the local peer, and verify devices. The first connection between two machines does not need a shared token; the target machine only shows a prompt. Report the install path, LAN address, and port 17890.
```

After the repo is cloned, the agent should use that skill as the install procedure.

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
- Screenshot and computer use prefer the bundled `agent-desktop` binary. Grant Screen Recording and Accessibility permission to the terminal or Node on macOS.
- Native fallbacks if `agent-desktop` is unavailable:
  - Screenshot: macOS `screencapture`; Linux `grim`, `gnome-screenshot`, `scrot`, or ImageMagick `import`; Windows PowerShell
  - Computer use: macOS Accessibility; Linux `xdotool`; Windows PowerShell

## Install a peer

Follow these steps on every machine that should join the LAN. Each machine uses the same install and start flow.

### 1. Clone the repo and install dependencies

Paste the [one-line install for agents](#one-line-install-for-agents) at the top of this README to Cursor or another agent. After clone, the agent follows `.cursor/skills/install-multi-platform-connect/SKILL.md`. After `npm install`, run commands from the repository root with `npx mpc`.

When `npx mpc agent` or `npx mpc mcp` starts, this clone checks GitHub for a newer `package.json` version. If GitHub is newer, it pulls the latest remote code, installs dependencies when needed, and restarts. The working tree must be clean for that pull. Set `MPC_NO_AUTO_UPDATE=1` to skip the check, or run `npx mpc update` to check immediately.

### 2. Start the peer

Keep this process running so other peers can reach this device, and so this device can control the others:

```bash
npx mpc agent
```

or:

```bash
npm run agent
```

A successful start prints output similar to:

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
The first connection from another LAN peer is allowed after a prompt; no shared token is required.
Keep this process running so other peers can reach this device.
```

Common options:

```bash
npx mpc agent --port 17890 --name lab-mac
```

| Flag / environment variable | Purpose |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | Peer HTTP port, default `17890` |
| `--name` / `MPC_DEVICE_NAME` | Advertised device name |
| `--host` | Listen address, default `0.0.0.0` |
| `MPC_TOKEN` | Override this peer token |

The first time two machines connect, they do not need to share a token. Later requests use the token exchanged during that first connection.

Incoming access is controlled by `accessMode` in `~/.multi-platform-connect/config.json`:

- `all` (default): the target peer prints a first-connection prompt and remembers the other machine.
- `whitelist`: only paired device ids can connect. On first connection, both the accessing machine and the accessed machine show the same 6-digit verification code. Confirm it on the accessed machine with `npx mpc pair confirm <code>`.

```bash
npx mpc access              # show the current mode
npx mpc access all          # allow every first LAN connection after a prompt
npx mpc access whitelist    # require whitelist pairing
npx mpc whitelist           # list allowed device ids
npx mpc pair pending        # show pending codes
npx mpc pair confirm 042681
```

### 3. Open LAN ports

Make sure every peer can reach every other peer on:

- TCP `17890`: peer HTTP API
- UDP `17891`: LAN discovery broadcast
- mDNS (UDP `5353`): automatic device discovery

If the system firewall blocks Node.js, allow inbound access to these ports.

### 4. Confirm the peer is ready

Check health on the local machine:

```bash
curl http://127.0.0.1:17890/health
```

List discovered peers from any machine:

```bash
npx mpc devices
```

The other devices should appear with `authorized` set to `true`. In `all` mode, the first successful listing pairs the machines. In `whitelist` mode, confirm the 6-digit code on the accessed machine first.

From any machine you can also operate another peer:

```bash
npx mpc screenshot --device <device-id> --out remote.png
npx mpc exec --device <device-id> -- uname -a
npx mpc shell --device <device-id>
```

### 5. Register a peer manually if discovery fails

If mDNS or broadcast is blocked, register the other address on this machine:

```bash
npx mpc peer add 192.168.1.20:17890
```

You can also set `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890`.

## Start MCP on any machine

This repo includes `.cursor/mcp.json`. Open the project in Cursor on any machine and enable that MCP server so the agent can call device tools.

You can also start it manually:

```bash
npx mpc mcp
```

MCP starts the local peer automatically. If a peer is already running on that machine, MCP reuses the existing process when the port is taken. Set `MPC_NO_LOCAL_AGENT=1` if MCP should skip starting the local peer.

## MCP tools available to the agent

| Tool | Purpose |
| --- | --- |
| `list_devices` | List LAN peers with OS, architecture, addresses, online status, and capabilities |
| `get_device` | Show details for one peer |
| `create_control` | Start a control conversation and return a `sessionId` to the controller |
| `select_device` | Choose a peer and create a control session, returning its `sessionId` |
| `get_selected_device` | Show the currently selected peer |
| `list_controls` | List control sessions created by this controller |
| `end_control` | End a control session |
| `screenshot` | Capture the screen of the device bound to `sessionId` and return the image |
| `run_command` | Run a command on `deviceId` or `sessionId` and return the command parameters, stdout, stderr, exit code, and duration |
| `start_command` | Start a long-running command and return a `jobId` immediately |
| `get_job` | Query background job status, pid, and exit code |
| `list_jobs` | List background jobs on the target device |
| `job_logs` | Read job logs by offset or from the tail while the job is still running |
| `wait_job` | Wait for a background job to finish or for the wait timeout |
| `stop_job` | Stop a background job and its child processes |
| `read_file` | Read a chunk of a remote file, including large logs and JSON artifacts |
| `list_dir` | List a remote directory such as an E2E artifact folder |
| `upload_file` | Upload a local file or directory to the target device |
| `download_file` | Download a remote file or directory, including screenshots and logs |
| `list_processes` | List processes on the target device, optionally filtered by name or command |
| `kill_process` | Stop a chosen process by pid after listing and confirming it |
| `computer_observe` | Capture the remote screen for `sessionId` and return display size plus cursor position |
| `computer_move` | Move the mouse on the device bound to `sessionId` |
| `computer_click` | Click on the device bound to `sessionId` |
| `computer_drag` | Drag on the device bound to `sessionId` |
| `computer_scroll` | Scroll on the device bound to `sessionId` |
| `computer_type` | Type text on the device bound to `sessionId` |
| `computer_key` | Press a key or shortcut on the device bound to `sessionId` |

Each control conversation is identified by a `sessionId`. Call `list_devices`, then pass `deviceId` to later tools. The MCP process creates or reuses one control session per device and keeps it for the life of that MCP process. `create_control` or `select_device` can still return a `sessionId` when a client wants to pass it explicitly. A machine can be controlled by only one live session at a time. The same controller can reclaim that session; another controller is rejected until the session ends or expires.

For command-line work, `npx mpc shell --device <id>` keeps one local process and one control session open. Later `exec`, `job`, and file commands for that device reuse it. Long jobs should use `job start`, then `job logs --tail 2000` or `--offset` instead of a multi-minute `job wait`.

## Common commands

```bash
npx mpc mcp                      # Start MCP on this peer
npx mpc agent                    # Start an equal LAN peer
npx mpc devices                  # List LAN peers
npx mpc screenshot --device <id> # Capture a peer screen
npx mpc exec --device <id> -- uname -a
npx mpc shell --device <id>      # Keep one control session for later CLI commands
npx mpc job start --device <id> -- npm test
npx mpc job logs --device <id> --id <jobId> --tail 2000
npx mpc get --device <id> --remote artifacts --local ./artifacts
npx mpc token                    # Print this peer token
npx mpc peer add <host:port>     # Register a peer manually
npx mpc access whitelist         # Require whitelist pairing
npx mpc pair confirm <code>      # Confirm a first-connection code
npx mpc update                   # Pull a newer GitHub version if one exists
npm test                                    # Run tests
npm run typecheck                           # Type-check
```
