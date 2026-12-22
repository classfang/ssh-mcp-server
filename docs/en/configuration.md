[Home](../../README_EN.md) · [中文](../zh-CN/configuration.md)

# Multiple hosts and configuration

Name each connection and select it with `connectionName` when calling a tool. Use a configuration file for different access policies, or pass multiple aliases if your hosts are already in SSH config.

[Configuration files](#configuration-files) · [Inline JSON](#inline-json) · [Legacy arguments](#legacy-arguments) · [Multiple host aliases](#multiple-host-aliases) · [Selecting a host](#selecting-a-host) · [Encrypted store](#encrypted-store)

## Configuration files

Create a JSON configuration file (e.g., `ssh-config.json`):

**Array Format:**
```json
[
  {
    "name": "dev",
    "host": "192.0.2.10",
    "port": 22,
    "username": "alice",
    "password": "{abc=P100s0}",
    "socksProxy": "socks://127.0.0.1:10808",
    "commandTimeoutMs": 120000,
    "maxOutputBytes": 10485760
  },
  {
    "name": "bastion",
    "host": "192.0.2.90",
    "port": 22,
    "username": "ops",
    "password": "YOUR_PASSWORD",
    "transportMode": "shell",
    "shellReadyTimeoutMs": 15000,
    "shellCommandTimeoutMs": 45000,
    "connectionTimeoutMs": 30000,
    "keepaliveIntervalMs": 10000,
    "keepaliveCountMax": 3
  },
  {
    "name": "prod",
    "host": "192.0.2.20",
    "port": 22,
    "username": "bob",
    "password": "yyy",
    "socksProxy": "socks://127.0.0.1:10808"
  },
  {
    "name": "secure-server",
    "host": "secure.example.com",
    "port": 22,
    "username": "admin",
    "password": "your_password",
    "privateKey": "/path/to/private/key",
    "tryKeyboard": true
  }
]
```

**Object Format:**
```json
{
  "dev": {
    "host": "192.0.2.10",
    "port": 22,
    "username": "alice",
    "password": "{abc=P100s0}",
    "socksProxy": "socks://127.0.0.1:10808",
    "commandTimeoutMs": 120000,
    "maxOutputBytes": 10485760
  },
  "bastion": {
    "host": "192.0.2.90",
    "port": 22,
    "username": "ops",
    "password": "YOUR_PASSWORD",
    "transportMode": "shell",
    "shellReadyTimeoutMs": 15000,
    "shellCommandTimeoutMs": 45000
  },
  "prod": {
    "host": "192.0.2.20",
    "port": 22,
    "username": "bob",
    "password": "yyy",
    "socksProxy": "socks://127.0.0.1:10808"
  }
}
```

Then use the `--config-file` parameter:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--config-file", "ssh-config.json"
      ]
    }
  }
}
```

## Inline JSON

You can pass JSON-formatted configuration strings directly:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--ssh", "{\"name\":\"dev\",\"host\":\"192.0.2.10\",\"port\":22,\"username\":\"alice\",\"password\":\"{abc=P100s0}\",\"socksProxy\":\"socks://127.0.0.1:10808\"}",
        "--ssh", "{\"name\":\"bastion\",\"host\":\"192.0.2.90\",\"port\":22,\"username\":\"ops\",\"password\":\"YOUR_PASSWORD\",\"transportMode\":\"shell\",\"shellReadyTimeoutMs\":15000}",
        "--ssh", "{\"name\":\"prod\",\"host\":\"192.0.2.20\",\"port\":22,\"username\":\"bob\",\"password\":\"yyy\",\"socksProxy\":\"socks://127.0.0.1:10808\"}"
      ]
    }
  }
}
```

## Legacy arguments

For simple cases without special characters in passwords, you can still use the legacy format:

```bash
npx @fangjunjie/ssh-mcp-server \
  --ssh "name=dev,host=192.0.2.10,port=22,user=alice,password=xxx" \
  --ssh "name=prod,host=192.0.2.20,port=22,user=bob,password=yyy"
```

> **⚠️ Note**: The legacy format may have issues with passwords containing special characters like `=`, `,`, `{`, `}`. Use Or For passwords with special characters.

## Multiple host aliases

`--host` accepts a comma-separated list of hosts, which switches the server into multi-connection mode: each host becomes an independent connection named after the host value itself, while a single `--host` value keeps the original single-host behavior (connection name remains `default`). Every host independently follows the same merge rules as single-host mode — an alias that matches SSH config expands to its HostName/Port/User/IdentityFile, and command-line parameters override field by field. This is ideal when all your hosts are already defined in `~/.ssh/config`, with no JSON needed:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "myserver,anotherserver",
        "--pty", "false"
      ]
    }
  }
}
```

Authentication resolution follows one of two modes depending on whether CLI authentication parameters (`--password`/`--privateKey`/`--agent`) are provided:

- **Not provided**: each alias resolves its own authentication from SSH config (the alias's IdentityFile first, then `~/.ssh` default identity file fallback, then the SSH agent)
- **Provided**: all hosts share the CLI authentication and SSH config IdentityFile entries are ignored (aliases and bare IPs behave identically, differing only in address expansion); `--passphrase` acts as the key decryption passphrase and is shareable

All other CLI policy parameters (`--pty`, `--whitelist`, timeouts, etc.) serve as process-level defaults shared by every host, with no per-server repetition needed. If any host lacks a username or authentication source, startup fails immediately listing that host. When different hosts need different policies (port, whitelist, timeout, etc.), use Instead.

## Selecting a host

In MCP tool calls, specify the connection name via the `connectionName` parameter. If omitted, the default connection is used.

Example (execute command on 'prod' connection):

```json
{
  "tool": "execute-command",
  "params": {
    "cmdString": "ls -al",
    "connectionName": "prod"
  }
}
```

Example (execute command with timeout options):

```json
{
  "tool": "execute-command",
  "params": {
    "cmdString": "ping -c 10 127.0.0.1",
    "connectionName": "prod",
    "timeout": 5000
  }
}
```

## Encrypted store

The store uses AES-256-GCM. Keep the key separate from the encrypted file. Import leaves the original plaintext file in place, and exported backups contain plaintext credentials.

```bash
# Create an empty encrypted store (also generates the key file, default ~/.ssh-mcp-server.key)
npx -y @fangjunjie/ssh-mcp-server config init --file ~/.ssh-mcp-server.enc

# Add a connection (prompts interactively when --password is omitted; --force overwrites)
npx -y @fangjunjie/ssh-mcp-server config add --file ~/.ssh-mcp-server.enc --name prod --host 10.0.0.5 --username ops --password '...'

# List connections (masked by default, --show-secrets reveals credentials)
npx -y @fangjunjie/ssh-mcp-server config list --file ~/.ssh-mcp-server.enc
npx -y @fangjunjie/ssh-mcp-server config remove --file ~/.ssh-mcp-server.enc prod

# Two-way migration with plaintext JSON (array or object format accepted)
npx -y @fangjunjie/ssh-mcp-server config import --in ssh-config.json --file ~/.ssh-mcp-server.enc
npx -y @fangjunjie/ssh-mcp-server config export --file ~/.ssh-mcp-server.enc --out backup.json
```

Export creates a new plaintext file and refuses to overwrite existing files. Import replaces all connections after verifying that the current key can open the existing store. When `SSH_MCP_CONFIG_KEY` is set and `--key` is omitted, initialization uses the environment variable and skips default key generation.

At runtime, point `--config-file` at the encrypted store — the format is auto-detected from the file header. Key resolution priority: `--config-key <keyfile|literal>` > env `SSH_MCP_CONFIG_KEY` > default key file `~/.ssh-mcp-server.key`. Key material can be a 64-char hex raw key (generated by `config init`) or any passphrase (derived via scrypt).

```bash
npx -y @fangjunjie/ssh-mcp-server --config-file ~/.ssh-mcp-server.enc --config-key ~/.ssh-mcp-server.key
```
