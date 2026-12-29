[Home](../../README_EN.md) · [中文](../zh-CN/operations.md)

# Commands and file transfers

Use `list-servers` to check connection names. Commands run with the remote account’s permissions. SFTP has its own [path restrictions](reference.md#sftp-paths).

[Listing servers](#listing-servers) · [Command filters](#command-filters) · [Command templates](#command-templates) · [Non-interactive sudo](#non-interactive-sudo) · [Timeouts and exit codes](#timeouts-and-exit-codes) · [Output limits](#output-limits) · [Background jobs](#background-jobs) · [Files and directories](#files-and-directories)

## Listing servers

You can use the MCP tool `list-servers` to get all available SSH serve (comma-separated values enable multi-connection mode)r configurations:

Example call:

```json
{
  "tool": "list-servers",
  "params": {}
}
```

Example response:

```json
[
  { "name": "dev", "host": "192.0.2.10", "port": 22, "username": "alice" },
  { "name": "prod", "host": "192.0.2.20", "port": 22, "username": "bob" }
]
```

## Command filters

Use `--whitelist` and `--blacklist` to restrict commands per connection. Separate regular expressions with commas. With a whitelist enabled, both foreground commands and background jobs must meet these rules before a whitelist pattern can match the entire original command.

- Command names can contain Unicode letters, combining marks, numbers and `_./+@:-`. Arguments may also contain `=` and commas after the first character.
- Separate words with one or more ASCII spaces. Leading or trailing spaces, quotes, backslashes, wildcards and shell expansions are rejected. For example, `ls /srv/app` proceeds to pattern matching, while `ls "$HOME"` and `ls *.log` are rejected immediately.

Restrict options and paths explicitly. The whitelist cannot limit what an authorized program does. Avoid unrestricted interpreters and options that launch other commands. For complex syntax, allow only a reviewed script at a fixed path.

Whitelist example (only allow read-only inspection commands):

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
        "--whitelist", "^ls(?: [A-Za-z0-9_./-]+)*$,^cat [A-Za-z0-9_./-]+$,^df(?: -[A-Za-z]+)*(?: [A-Za-z0-9_./-]+)?$"
      ]
    }
  }
}
```

Blacklist example (block destructive commands):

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
        "--blacklist", "^\\s*[rR][mM] .*,^\\s*[sS][hH][uU][tT][dD][oO][wW][nN].*,^\\s*[rR][eE][bB][oO][oO][tT].*"
      ]
    }
  }
}
```

> Note: Blacklist patterns are case-sensitive by default: `^shutdown.*` does not stop `Shutdown /a`. The example uses character classes such as `[sS]` for compatibility across Node.js versions, without scoped modifiers such as `(?i:pattern)`. Older Node.js versions may not support scoped modifiers; bare `(?i)` is also unsupported in JavaScript. Invalid patterns make the server fail at startup. Escape backslashes inside JSON: write `\\s` for the regex `\s` to tolerate leading whitespace.
>
> Note: If both whitelist and blacklist are specified, the command must fully match a whitelist pattern and must not match a blacklist pattern. Always use explicit `^` and `$` anchors in whitelist patterns to make them easy to read and audit. If several operations must be combined, put that logic in a separately reviewed script and whitelist only the fixed script invocation; do not try to parse shell syntax with simple string splitting.

## Command templates

`commandTemplate` wraps every executed command in a template — useful for switching user via `su`, running inside a container, or jumping through another host. Use `<quotedCommand>` when the command is passed as a shell argument, or `<command>` for raw insertion. The template is applied **after** the working-directory `cd` is prepended, so the entire `cd ... && <actual command>` chain gets wrapped.

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "npx",
      "args": [
        "-y",
        "@fangjunjie/ssh-mcp-server",
        "--host", "10.0.0.1",
        "--port", "22",
        "--username", "deploy",
        "--password", "xxx",
        "--command-template", "su root -c <quotedCommand>"
      ]
    }
  }
}
```

Executing `ls /app` with directory `/data` actually sends:

```
su root -c 'cd -- '\''/data'\'' && ls /app'
```

Other useful templates:

```text
sudo bash -c <quotedCommand>
docker exec -i mycontainer sh -c <quotedCommand>
ssh jumphost <quotedCommand>
```

## Non-interactive sudo

Add the following field to a trusted JSON connection. Inject the password into the named environment variable through a secret manager before starting MCP. Keep passwords out of command lines, configuration files and tool arguments.

```json
{
  "sudo": {
    "passwordEnv": "SSH_MCP_SUDO_PASSWORD_OPS",
    "commands": ["sudo /usr/bin/id -u"]
  }
}
```

Pass exactly `sudo /usr/bin/id -u` to `execute-command`. Normal command filters still apply. Use `exec` without a directory or template. Background jobs are unsupported. Use absolute executable paths and space-separated arguments without quotes, variables or shell expressions. Use `SSH_MCP_SUDO_PASSWORD` with an optional underscore and uppercase alphanumeric suffix. The server responds once over non-PTY stdin when `/usr/bin/sudo` sends the unique prompt for this invocation. Policies requiring a TTY or multiple challenges are unsupported. Restrict sudoers on the host. Avoid granting access to interpreters or mutable scripts. This list controls password delivery only.

## Timeouts and exit codes

The `execute-command` tool supports timeout options to prevent commands from hanging indefinitely:

- **timeout**: Per-call command execution timeout in milliseconds (optional); when provided, it overrides the connection setting, otherwise the connection setting or its 30000ms default is used
- Set `commandTimeoutMs` per connection in the JSON config file to change that default, so callers do not have to pass `timeout` on every call (`exec` mode)
- The `shell` mode equivalent is `shellCommandTimeoutMs`
- A `timeout` passed with the call always takes precedence over both settings
- Connections use SSH keepalives by default (`keepaliveIntervalMs`: 10000, `keepaliveCountMax`: 3) and respect `connectionTimeoutMs` for connection setup
- SFTP open and transfer operations respect `sftpTimeoutMs` (default 300000ms)
- In `exec` mode, two consecutive failures to open an exec or SFTP channel cause the server to retire the idle SSH connection. A successful open resets the count. If another operation is using the connection, the server checks again on the next open failure.
- The server retries once on a fresh connection only when the command was never sent (for example, a PTY request was refused) or the SFTP transfer has yet to start. Background status probes never trigger a retry on a new connection. For `Unable to exec`, the server returns `retriable: false` because the outcome is unknown. Check the remote state before resubmitting the command.
- Error responses include stable `code`, `message`, and `retriable` fields for easier agent-side handling
- A command that ran but exited non-zero (e.g. `grep` with no match, `diff` with differences) is returned as its output followed by `[exit code] N`, not as a tool error and not wrapped in JSON. Real failures (timeout, connection, validation) still return `code`/`message`/`retriable` as described above

This is particularly useful for commands like `ping`, `tail -f`, or other long-running processes that might block execution.

## Output limits

The combined captured `stdout` and `stderr` for each command is limited to protect the MCP server from large files or unbounded output:

- Set `maxOutputBytes` in a JSON connection configuration; the default is `10485760` bytes (10 MiB)
- `maxOutputBytes` must be a non-negative integer; `0` disables the limit, which is not recommended for untrusted commands
- When output exceeds the limit, the remote command is aborted and the tool returns an `OUTPUT_LIMIT_EXCEEDED` error with the captured, truncated output instead of reporting success
- With `pty: false`, warnings and progress written to `stderr` by successful commands are preserved in a `[stderr]` section
- The limit applies to both `exec` and `shell` mode. `exec` mode closes just that command's channel, whereas the `shell` channel is shared by every command on the connection and the remote keeps writing after an abort, so the connection is dropped instead — the same way a shell mode command timeout behaves

## Background jobs

`execute-command` gives up on a command once it times out. Long tasks such as builds and deploys should use background jobs instead:

- `job-start` starts the command in the background on the server and returns a `job_id` right away. The command goes through `commandWhitelist` / `commandBlacklist` exactly like `execute-command`
- `job-status` returns the state (`running` / `exited` / `killed` / `lost`), exit code, elapsed time and output. Without `offset` it returns the end of the output (`tailBytes`, default 8192); with `offset` it continues from that byte and names the `next offset`, so repeated polling only reads what is new
- `job-kill` sends `SIGTERM`, then `SIGKILL` after 5 seconds, and terminates child processes recursively
- `job-list` lists recent jobs with their state
- Job state (command, output, pid, exit code) lives on the server under `~/.ssh-mcp-jobs/<id>/`, so it survives an MCP restart or a dropped SSH connection. Job directories older than 7 days are pruned on the next `job-start`
- `job-kill` only signals a process whose command line carries the job id, so a reused pid can never make it kill an unrelated process; such a job is reported as `lost`
- The server needs a POSIX `sh`; with `setsid` available a job gets its own process group. Works in `shell` (bastion) mode too

## Files and directories

- `read-file` reads one byte range of a remote text file (`offset`/`length`, at most 65536 bytes by default). The result starts with a `[bytes] start-end of total` header and names the `next offset` when more remains, so large files can be paged. Binary content (NUL bytes or a large share of invalid UTF-8) is refused with a hint to use `download`
- `write-file` writes text straight to a remote file (`append: true` appends, `mode` sets the permission bits of a newly created file). The content never passes through a shell, so quotes, `$`, backticks and multi-line text need no escaping
- `upload` / `download` transfer a directory recursively when the path is a directory: the remote directory is created if missing, symlinks and other non-regular entries are skipped, and at most 2000 files are transferred per call (archive larger trees first). Files are transferred one by one with the same path checks as a single file
- All of these use SFTP, respect `allowedLocalPaths` / `allowedRemotePaths`, and are unavailable in `shell` mode
