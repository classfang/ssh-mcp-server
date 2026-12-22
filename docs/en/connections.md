[Home](../../README_EN.md) · [中文](../zh-CN/connections.md)

# SSH connections and authentication

Verify the [host key](reference.md#host-keys) as the account running MCP. Put each option and its value in separate `args` entries.

[SSH aliases](#ssh-aliases) · [Private keys](#private-keys) · [Passphrases](#passphrases) · [Passwords](#passwords) · [Multi-factor authentication](#multi-factor-authentication) · [Agent forwarding](#agent-forwarding) · [Proxies](#proxies) · [Bastion hosts](#bastion-hosts) · [Menu navigation](#menu-navigation) · [Windows hosts](#windows-hosts)

## SSH aliases

If you already have a host alias in `~/.ssh/config`, the server reads connection parameters directly from it — no need to repeat them in `mcp.json`.

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "myserver"
      ]
    }
  }
}
```

Assuming your `~/.ssh/config` contains:

```
Host myserver
    HostName 192.0.2.10
    Port 22
    User ops
    IdentityFile ~/.ssh/id_rsa
```

You can also specify a custom SSH config file path:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "myserver",
        "--ssh-config-file", "/path/to/custom/ssh_config"
      ]
    }
  }
}
```

**Note**: Command-line parameters take precedence over SSH config values. For example, if you specify `--port 2222`, it will override the port from SSH config.

For several aliases, see [multiple host aliases](configuration.md#multiple-host-aliases).

## Private keys

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "192.0.2.10",
        "--port", "22",
        "--username", "ops",
        "--privateKey", "~/.ssh/id_rsa"
      ]
    }
  }
}
```

## Passphrases

These placeholders illustrate the argument format. Passwords and passphrases may appear in client files, shell history or process listings. Prefer an agent or the [encrypted store](configuration.md#encrypted-store).

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "192.0.2.10",
        "--port", "22",
        "--username", "ops",
        "--privateKey", "~/.ssh/id_rsa",
        "--passphrase", "YOUR_PASSWORD"
      ]
    }
  }
}
```

## Passwords

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "192.0.2.10",
        "--port", "22",
        "--username", "ops",
        "--password", "YOUR_PASSWORD"
      ]
    }
  }
}
```

## Multi-factor authentication

When the SSH server requires multi-factor authentication (password + private key + 2FA verification code), enable `tryKeyboard`. The password and private key are auto-supplied. For non-password prompts, set `SSH_MCP_2FA_CODE` in the server environment before connecting.

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "example.com",
        "--port", "22",
        "--username", "user",
        "--password", "your_password",
        "--privateKey", "/path/to/key",
        "--try-keyboard"
      ]
    }
  }
}
```

**Authentication flow:**
1. Private key authentication (if provided)
2. Password authentication (if provided)
3. Keyboard-interactive for 2FA code via `SSH_MCP_2FA_CODE`

## Agent forwarding

With `--host`, matching SSH config entries can set `ForwardAgent yes/no`. Forwarding defaults to off. Use `--forward-agent false` to disable it or `--forward-agent true` to enable it for all selected hosts. JSON connections use `"forwardAgent": true`. The socket comes from `--agent`, `SSH_AUTH_SOCK` or the Windows OpenSSH Agent pipe. Setting `--agent` alone enables local authentication only.

Only forward to trusted destinations. A remote host can request signatures from the forwarded agent. The parser does not fully support OpenSSH `Match`, conditional Include or custom ForwardAgent sockets. Disable automatic forwarding and configure individual connections if you rely on such directives.

## Proxies

When the target host is only reachable through a proxy, use `--proxy` with a SOCKS5, HTTP, or HTTPS proxy.

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "192.0.2.10",
        "--port", "22",
        "--username", "ops",
        "--password", "YOUR_PASSWORD",
        "--proxy", "http://username:password@proxy.example.com:8080"
      ]
    }
  }
}
```

Supported URL formats:

```text
socks://username:password@proxy-host:1080
socks5://username:password@proxy-host:1080
http://username:password@proxy-host:8080
https://username:password@proxy-host:8443
```

HTTP and HTTPS proxies use the `CONNECT` method to tunnel to the SSH server, with optional Basic proxy authentication. HTTP and HTTPS default to ports `80` and `443`; SOCKS5 requires an explicit port. HTTPS proxy certificates are verified using the default Node.js trust store.

The existing `socksProxy` configuration and `--socksProxy` option remain supported for backward compatibility, but only accept `socks://` and `socks5://`. Do not configure both `proxy` and `socksProxy`.

## Bastion hosts

`transportMode` defaults to `exec`. Switch to `shell` when:

- SSH login succeeds but `exec` command execution fails
- The remote side requires shell startup scripts, banners, or environment initialization first
- The target effectively exposes only an interactive shell (bastion hosts, jump hosts, network devices)

Behavior differences:

- `exec`: supports `execute-command`, `upload`, and `download`
- `shell`: runs commands through a persistent shell session with an internal command queue, but does **not** support `upload` / `download` because SFTP is unavailable in this mode

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "bastion.example.com",
        "--port", "22",
        "--username", "ops",
        "--password", "YOUR_PASSWORD",
        "--transport-mode", "shell",
        "--shell-ready-timeout", "15000"
      ]
    }
  }
}
```

In JSON config files you can also set `shellCommandTimeoutMs` to override the default per-command timeout for shell-backed connections.

## Menu navigation

For a menu-based gateway, add these fields to the JSON connection to wait for the asset prompt, select the host and wait for its shell.

```json
{
  "transportMode": "shell",
  "shellReadyTimeoutMs": 15000,
  "shellMenu": [
    { "expect": "Opt>", "send": "app01" },
    { "expect": "ops@app01:" }
  ]
}
```

Prompts are literal strings. An empty string sends Enter. Omit `send` to wait only. Up to 20 steps share one menu timeout (`shellReadyTimeoutMs`). The POSIX shell probe runs after the menu. Substitute your actual prompts and keep passwords and OTPs out of these steps.

## Windows hosts

Windows OpenSSH defaults to `cmd.exe`. If JSON quotes disappear from PowerShell commands, check the default shell with native SSH. With PowerShell 7 installed, inspect and set [DefaultShell](https://learn.microsoft.com/windows-server/administration/openssh/openssh-server-configuration) in an elevated PowerShell session on the remote host. Record the previous value and keep console access available. This affects all new SSH sessions.

```powershell
Get-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue
$pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value $pwsh -PropertyType String -Force
```

Reconnect and test `'{"name":"中文"}' | ConvertFrom-Json` in `exec` mode without a directory or template. Output is decoded as UTF-8. Check the program’s output encoding if text is garbled. A shell change cannot convert every legacy code page. Restore the previous value or remove the new property to roll back. Persistent shell probes, background jobs and directory changes still require POSIX syntax.
