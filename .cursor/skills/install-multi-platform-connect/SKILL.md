---
name: install-multi-platform-connect
description: Installs and verifies the multi-platform-connect LAN peer and MCP server. Use when the user asks to install, set up, bootstrap, or configure multi-platform-connect, or when following the README one-line install.
---

# Install multi-platform-connect

Follow these steps in order. Do not skip verification.

## Checklist

```
Install progress:
- [ ] 1. Check Node.js 20+
- [ ] 2. Clone and npm install
- [ ] 3. Share or create the token
- [ ] 4. Configure MCP
- [ ] 5. Start the local peer
- [ ] 6. Check ports and OS permissions
- [ ] 7. Verify health and devices
- [ ] 8. Report results to the user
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

Work from the repository root for every later command.

## 3. Share or create the token

Peers authenticate with one shared token stored in `~/.multi-platform-connect/config.json` (`%USERPROFILE%\.multi-platform-connect\config.json` on Windows).

- If the user provided a token, persist it before starting anything: write that value into `config.json` as `token`, or export `MPC_TOKEN` for the current process.
- If the user did not provide a token, run `npx tsx src/cli.ts token` once to create config, then keep that token and send it back so other machines can join.

Every machine on the LAN must use the same token.

## 4. Configure MCP

This repo already contains `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "multi-platform-connect": {
      "command": "npx",
      "args": ["tsx", "src/cli.ts", "mcp"]
    }
  }
}
```

If the current agent environment needs an explicit MCP config, register the same command with `cwd` set to the repository root. Starting MCP also starts the local peer.

## 5. Start the local peer

Keep one of these running:

```bash
npx tsx src/cli.ts agent
```

or enable the MCP server, which starts the peer automatically.

A successful peer start prints a LAN URL such as `http://192.168.1.20:17890`. Leave that process running.

## 6. Ports and OS permissions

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

## 7. Verify

```bash
curl http://127.0.0.1:17890/health
npx tsx src/cli.ts devices
```

Health should return `{"ok":true}`. Other LAN peers should appear with `authorized: true`. If a peer is online but `authorized` is `false`, the tokens do not match.

If discovery fails, register the other machine:

```bash
npx tsx src/cli.ts peer add <host:port>
```

Optional remote checks:

```bash
npx tsx src/cli.ts screenshot --device <device-id> --out remote.png
npx tsx src/cli.ts exec --device <device-id> -- uname -a
```

## 8. Report to the user

Return:

- Install path
- Shared token
- LAN address and port `17890`
- Whether MCP is configured
- Whether `devices` shows authorized peers
- Any permission or firewall action the user still must do
- That later tests use `list_devices`, `select_device`, `screenshot`, `run_command`, and the `computer_*` tools
