[Home](../../README_EN.md) · [中文](../zh-CN/reference.md)

# Deployment and security

When upgrading from 1.x, check Node.js, trusted host keys and remote directory permissions.

[Runtime and protocol](#runtime-and-protocol) · [Host keys](#host-keys) · [SFTP paths](#sftp-paths) · [Streamable HTTP](#streamable-http) · [Deployment checklist](#deployment-checklist) · [CLI options](#cli-options)

## Runtime and protocol

Requires Node.js 20 or later. Both stdio and Streamable HTTP support MCP 2026-07-28 and legacy `initialize` clients. Use an SDK to send `server/discover` with the protocol version, client information and capabilities.

## Host keys

By default the MCP service account reads `~/.ssh/known_hosts`. Unknown hosts, mismatched keys and unreadable trust files stop the connection before authentication.

Obtain the host key fingerprint from the administrator or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` on a trusted server console. Check the key type negotiated by the client and verify the key before saving it with OpenSSH. Proxied connections verify the destination host.

- The default lookup uses the actual hostname or IP and `[host]:port` for nonstandard ports. Exact name lists and OpenSSH hashed names are supported. Wildcard grants and host certificate authorities are unsupported.
- Use `--host-key-fingerprint` for one host or with `config add`. For JSON and multiple connections, set `hostKeyFingerprint` per host. Include the `SHA256:` prefix and omit trailing `=` padding. An explicit pin replaces file lookup. Verify a rotated key independently before updating it.

### First-time host verification

Run [OpenSSH](https://man.openbsd.org/ssh.1#VERIFYING_HOST_KEYS) as the account that runs MCP. Use the same host and port as your MCP configuration. For example, run `ssh ops@192.0.2.10` on port 22 or `ssh -p 2222 ops@192.0.2.10` on port 2222. Replace the example values with your own.

On first connection, the SSH terminal may display the following prompt. MCP cannot answer it for you.

```text
The authenticity of host '192.0.2.10 (192.0.2.10)' can't be established.
ED25519 key fingerprint is SHA256:...
Are you sure you want to continue connecting (yes/no/[fingerprint])?
```

1. Compare the full fingerprint with the one supplied by your administrator or shown on a trusted server console. If it differs or you cannot verify it, enter `no` and stop.
2. If it matches, enter `yes` to save the key in `~/.ssh/known_hosts`.
3. Complete login, type `exit`, then retry the connection in your MCP client.

## SFTP paths

Use canonical directories in `allowedRemotePaths`. The server must support REALPATH and LSTAT. Existing targets and parents of new targets are checked, including during recursive transfers. Writes to final symlinks are refused. Checking a path and opening it are separate operations. If other processes can replace directories concurrently, enforce isolation with server permissions, a dedicated account or chroot. These checks apply only to SFTP and do not restrict shell commands.

## Streamable HTTP

The process uses stdio by default, so existing `command` / `args` client configs keep working. To let a client connect by URL, start the same process with `--mcp-transport http`. It then serves MCP Streamable HTTP, by default at `http://127.0.0.1:3000/mcp`.

Start the server locally. Keep the token in an environment variable so it does not show up in the process list:

```bash
export SSH_MCP_HTTP_TOKEN='replace-with-a-long-random-token'
npx -y @fangjunjie/ssh-mcp-server \
  --mcp-transport http \
  --http-host 127.0.0.1 \
  --http-port 3000 \
  --host 192.0.2.10 \
  --port 22 \
  --username ops \
  --privateKey ~/.ssh/id_rsa
```

Point the MCP client at that URL:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-a-long-random-token"
      }
    }
  }
}
```

When both `--http-token` and `SSH_MCP_HTTP_TOKEN` are set, the command-line value wins. Without a token, bind to `127.0.0.1` only. Listening on `0.0.0.0` or any other non-local address lets every client that can reach the port run remote commands; the process prints a warning at startup.

The server checks Host against the bind address and actual port. On `0.0.0.0` or `::`, it uses the local IP of each connection. Loopback also accepts `localhost`, `127.0.0.1` and `[::1]`. Clients may omit Origin. Direct connections accept same-origin HTTP by default. Untrusted Host or Origin values receive HTTP 403.

For a reverse proxy, mapped container port or custom domain, allow the exact Host the server receives. For example, if the proxy preserves `mcp.example.com`, terminates HTTPS and the browser sends `Origin: https://mcp.example.com`, append these options.

```bash
--http-allowed-hosts mcp.example.com --http-allowed-origins https://mcp.example.com
```

The lists are independent and do not support wildcards. Include the scheme, hostname and non-default port in each origin, without a path or trailing slash. Extra hosts do not implicitly authorize origins. Origin validation neither enables CORS nor replaces bearer authentication.

## Deployment checklist

- **Command Whitelisting**: It is *strongly recommended* to use the `--whitelist` option to restrict the set of commands that can be executed. Without a whitelist, any command can be executed on the remote server, which can be a significant security risk.
- **Private Key Security**: The server reads the SSH private key into memory. Ensure that the machine running the `ssh-mcp-server` is secure. Do not expose the server to untrusted networks.
- **HTTP Endpoint**: HTTP mode binds to `127.0.0.1` by default. Set `--http-token` or `SSH_MCP_HTTP_TOKEN` before listening on another interface. The token is the key to remote command execution; use a long random value and prefer the environment variable.
- **Denial of Service (DoS)**: The server does not have built-in rate limiting. An attacker could potentially launch a DoS attack by flooding the server with connection requests or large file transfers. It is recommended to run the server behind a firewall or reverse proxy with rate-limiting capabilities.
- **Path Traversal**: The server has built-in protection against path traversal attacks on the local filesystem. However, it is still important to be mindful of the paths used in `upload` and `download` commands.
- **Local Transfer Scope**: By default, uploads and downloads are limited to the server process’s working directory. Starting with 2.0.4, `--allowed-local-paths` or `allowedLocalPaths` replaces this default. For example, `["/srv/transfer"]` allows only that directory and its contents. Use `["/srv/transfer", "."]` to also allow the working directory. An empty list `[]` disables local uploads and downloads.
- **Remote Transfer Scope**: SFTP upload/download accepts POSIX absolute paths (e.g. `/var/log/app.log`) and Windows drive-absolute paths (e.g. `C:/Users/foo/bar.txt`, auto-normalized to forward slashes). If `allowedRemotePaths` (or `--allowed-remote-paths`) is not configured, any remote path is accepted and the server prints a startup warning. Configure `allowedRemotePaths` to whitelist a small set of remote directories; this is strongly recommended to prevent prompt-injection-driven reads or writes of files like `~/.ssh/authorized_keys` or `/etc/sshd_config`.

## CLI options

```bash
npx -y @fangjunjie/ssh-mcp-server --help
```

```text
Options:
  --config-file       Connection file (JSON or encrypted store)
  --config-key        Key file path or key for the encrypted store
  --host-key-fingerprint  SHA256 fingerprint for a single host
  --forward-agent <true|false>  Enable or disable SSH agent forwarding
  --ssh-config-file   SSH config file path (default: ~/.ssh/config)
  --ssh               SSH connection configuration (can be JSON string or legacy format)
  -h, --host          SSH server host address or alias from SSH config
  -p, --port          SSH server port
  -u, --username      SSH username
  -w, --password      SSH password
  -k, --privateKey    SSH private key file path
  -P, --passphrase    Private key passphrase (if any)
  -a, --agent         SSH agent socket path
  --try-keyboard      Enable keyboard-interactive authentication for 2FA/MFA (default: false)
  -W, --whitelist     Command whitelist, comma-separated regular expressions
  -B, --blacklist     Command blacklist, comma-separated regular expressions
  --proxy             Proxy URL supporting SOCKS5, HTTP, and HTTPS
  -s, --socksProxy    Legacy SOCKS5 proxy URL
  --allowed-local-paths   Local transfer roots, comma-separated (replaces the working directory default)
  --allowed-remote-paths  Allowed remote paths (POSIX absolute or Windows drive-absolute, e.g. /var/log or C:/Users) for SFTP upload/download, comma-separated
  --transport-mode    SSH transport mode: exec or shell (default: exec)
  --shell-ready-timeout   Shell readiness probe timeout in milliseconds (default: 10000)
  --command-template  Command template, use <quotedCommand> for shell arguments or <command> for raw insertion
  --pty               Allocate pseudo-tty for command execution (default: true)
  --pre-connect       Pre-connect to all configured SSH servers on startup
  --mcp-transport     MCP client transport: stdio or http (default: stdio)
  --http-host         HTTP bind address (default: 127.0.0.1)
  --http-port         HTTP listen port (default: 3000; 0 lets the OS assign one)
  --http-path         HTTP endpoint path (default: /mcp)
  --http-allowed-hosts    Extra Host values including port as received, comma-separated
  --http-allowed-origins  Extra HTTP(S) origins, comma-separated
  --http-token        HTTP bearer token; falls back to the SSH_MCP_HTTP_TOKEN environment variable
  --version, -v       Print package version
  --help              Print this help message
```
