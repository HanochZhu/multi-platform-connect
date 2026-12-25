---
name: install-multi-platform-connect
description: Installs and verifies the multi-platform-connect (mpc) LAN peer and MCP server. Use when the user asks to install, set up, bootstrap, or configure multi-platform-connect or mpc, or when following the README one-line install.
---

# Install multi-platform-connect (mpc)

Follow these steps in order. Do not skip verification.

## Checklist

```
Install progress:
- [ ] 1. Check Node.js 20+
- [ ] 2. Clone and npm install
- [ ] 3. Configure MCP
- [ ] 4. Start the local peer
- [ ] 5. Check ports and OS permissions
- [ ] 6. Verify health and devices
- [ ] 7. Report results to the user
```

## 1. Check Node.js

```bash
node -v
```

Require Node.js 20 or later. If Node is missing or too old, stop and tell the user.

## 2. Clone and install

If the repo is not already the workspace:

```bash
git clone https://github.com/HanochZhu/multi-platform-connect.git
cd multi-platform-connect
```

Then:

```bash
npm install
```

Work from the repository root for every later command. After install, the short command is `npx mpc`.

Starting `npx mpc agent` or `npx mpc mcp` checks GitHub for a newer version and pulls the latest remote code when one exists. Keep the clone clean so that update can fast-forward. Set `MPC_NO_AUTO_UPDATE=1` to skip the check.

The first connection between two machines does not need a shared token. Each peer keeps its own token in `~/.multi-platform-connect/config.json` (`%USERPROFILE%\.multi-platform-connect\config.json` on Windows).

Check `accessMode` in that config:

- `all` (default): the first connection shows a prompt, then the peer is remembered.
- `whitelist`: the first connection shows the same 6-digit code on both machines. Confirm it on the accessed machine with `npx mpc pair confirm <code>`.

## 3. Configure MCP

This repo already contains `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "mpc": {
      "command": "node",
      "args": ["bin/mpc.js", "mcp"]
    }
  }
}
```

If the current agent environment needs an explicit MCP config, register the same command with `cwd` set to the repository root. Starting MCP also starts the local peer.

## 4. Start the local peer

Keep one of these running:

```bash
npx mpc agent
```

or enable the MCP server, which starts the peer automatically.

A successful peer start prints a LAN URL such as `http://192.168.1.20:17890`. Leave that process running.

## 5. Ports and OS permissions

The machine must accept:

- TCP `17890`: peer HTTP API
- UDP `17891`: LAN discovery broadcast
- UDP `5353`: mDNS

Tell the user to allow Node.js through the firewall if those ports are blocked.

Platform notes:

- macOS: ask the user to grant Screen Recording and Accessibility to the terminal or Node
- Linux screenshot: one of `grim`, `gnome-screenshot`, `scrot`, or ImageMagick `import`
- Linux computer-use: `xdotool`
- Windows: built-in PowerShell is enough

## 6. Verify

```bash
curl http://127.0.0.1:17890/health
npx mpc devices
```

Health should return `{"ok":true}`. Other LAN peers should appear with `authorized: true` after pairing. In `all` mode, the first successful listing pairs the machines and the target peer prints a prompt. In `whitelist` mode, both machines show a 6-digit code and the peer stays unauthorized until `pair confirm` succeeds.

If discovery fails, register the other machine:

```bash
npx mpc peer add <host:port>
```

Optional remote checks:

```bash
npx mpc screenshot --device <device-id> --out remote.png
npx mpc exec --device <device-id> -- uname -a
```

## 7. Report to the user

Return:

- Install path
- LAN address and port `17890`
- Whether MCP is configured
- Whether `devices` shows authorized peers
- Any permission or firewall action the user still must do
- That later tests use `list_devices`, then `workspace` to find an existing checkout and prepare an isolated worktree, then `run_command`, `job`, `shell`, `file`, `process`, and the `computer_*` tools with `deviceId`. The MCP process creates and reuses the control session. `select_device` remains available when a default device or `sessionId` is needed. Long jobs should use `job start` and `job wait`, which returns status and logs even on timeout.
- The current `accessMode`, and that whitelist mode needs a matching 6-digit code on both machines
