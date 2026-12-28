<div align="center">

<img src="images/ssh-mcp-server-logo-v3.webp" alt="ssh-mcp-server" width="124">

# SSH MCP Server

Run commands, transfer files and manage background jobs over SSH from an MCP client.

[![npm](https://img.shields.io/npm/v/@fangjunjie/ssh-mcp-server)](https://www.npmjs.com/package/@fangjunjie/ssh-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/@fangjunjie/ssh-mcp-server)](https://www.npmjs.com/package/@fangjunjie/ssh-mcp-server)
[![GitHub Stars](https://img.shields.io/github/stars/classfang/ssh-mcp-server)](https://github.com/classfang/ssh-mcp-server)
[![CI](https://github.com/classfang/ssh-mcp-server/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/classfang/ssh-mcp-server/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)

[中文](README.md) · English · [Guides](#guides) · [Releases](https://github.com/classfang/ssh-mcp-server/releases)

</div>

## Quick start

Use **Node.js 20+** and an MCP client that supports stdio. This example uses a private key. You can also use an [SSH alias](docs/en/connections.md#ssh-aliases) or [password](docs/en/connections.md#passwords).

### 1. Check the SSH connection

Run this as the account that starts MCP. Replace the username, hostname and key path with your own.

```bash
ssh -i ~/.ssh/id_ed25519 ops@server.example.com
```

On first use, verify the fingerprint with your administrator before accepting it, then exit SSH. **Since 2.0**, the server checks `~/.ssh/known_hosts` by default. For password logins, you also need to [verify the host](docs/en/reference.md#first-time-host-verification). Alternatively, [pin a verified fingerprint](docs/en/reference.md#host-keys).

### 2. Add the MCP server

Use the same host and key below. If your client already has an `mcpServers` object, add only the `ssh` entry.

```json
{
  "mcpServers": {
    "ssh": {
      "command": "npx",
      "args": [
        "-y", "@fangjunjie/ssh-mcp-server@2",
        "--host", "server.example.com",
        "--username", "ops",
        "--privateKey", "~/.ssh/id_ed25519",
        "--pty", "false",
        "--whitelist", "^whoami$",
        "--allowed-remote-paths", "/srv/app"
      ]
    }
  }
}
```

This example allows only `whoami` and limits SFTP reads and writes to `/srv/app`. Replace it with an authorized directory. [Command filters](docs/en/operations.md#command-filters) and [SFTP paths](docs/en/reference.md#sftp-paths) apply independently.

### 3. Verify the connection

Reload the client configuration and ask your assistant to run this check.

> Call `list-servers`, then run `whoami` with `execute-command`.

The first command opens the SSH connection by default. An initial `disconnected` status is normal. With the example account, the command should return `ops`.

## Guides

| Task | Guide |
| --- | --- |
| Connect to a server | [Private keys](docs/en/connections.md#private-keys) · [MFA](docs/en/connections.md#multi-factor-authentication) · [Agent forwarding](docs/en/connections.md#agent-forwarding) · [Proxies](docs/en/connections.md#proxies) |
| Use a gateway or Windows host | [Bastion hosts](docs/en/connections.md#bastion-hosts) · [Menu navigation](docs/en/connections.md#menu-navigation) · [Windows quoting and encoding](docs/en/connections.md#windows-hosts) |
| Manage connections | [Multiple hosts](docs/en/configuration.md) · [Encrypted storage and migration](docs/en/configuration.md#encrypted-store) · [Setup assistant](skills/ssh-mcp-helper/SKILL.md) |
| Control command execution | [Templates](docs/en/operations.md#command-templates) · [Non-interactive sudo](docs/en/operations.md#non-interactive-sudo) · [Timeouts](docs/en/operations.md#timeouts-and-exit-codes) · [Output limits](docs/en/operations.md#output-limits) |
| Deploy the server | [Streamable HTTP](docs/en/reference.md#streamable-http) · [Protocol support](docs/en/reference.md#runtime-and-protocol) · [Security checklist](docs/en/reference.md#deployment-checklist) · [CLI options](docs/en/reference.md#cli-options) |

## Tools

| Task | MCP tools |
| --- | --- |
| [List connections](docs/en/operations.md#listing-servers) | `list-servers` |
| [Run commands](docs/en/operations.md#timeouts-and-exit-codes) | `execute-command` |
| [Read and write text](docs/en/operations.md#files-and-directories) | `read-file`, `write-file` |
| [Transfer files or directories](docs/en/operations.md#files-and-directories) | `upload`, `download` |
| [Manage background jobs](docs/en/operations.md#background-jobs) | `job-start`, `job-status`, `job-list`, `job-kill` |

Use [`connectionName`](docs/en/configuration.md#selecting-a-host) to target a specific host. SFTP tools are unavailable in `shell` mode.

## Feedback

[Contributing](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md)

[Open an issue](https://github.com/classfang/ssh-mcp-server/issues) with reproduction steps. Remove credentials from logs and configuration files before sharing them.

## Star history

[![Star History](https://api.star-history.com/svg?repos=classfang/ssh-mcp-server&type=Date)](https://www.star-history.com/#classfang/ssh-mcp-server&Date)
