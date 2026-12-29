[返回首页](../../README.md) · [English](../en/operations.md)

# 命令执行与文件操作

用 `list-servers` 确认连接名称。`execute-command` 使用远端账户权限，SFTP 工具另有[路径限制](reference.md#sftp-路径限制)。

[查看连接](#查看连接) · [命令权限](#命令权限) · [命令模板](#命令模板) · [非交互式 sudo](#非交互式-sudo) · [超时与退出码](#超时与退出码) · [输出限制](#输出限制) · [后台任务](#后台任务) · [文件与目录](#文件与目录)

## 查看连接

`list-servers` 返回连接摘要和 JSON 数据。它不会列出密码或私钥。

调用示例：

```json
{
  "tool": "list-servers",
  "params": {}
}
```

返回字段节选

```json
[
  { "name": "dev", "host": "192.0.2.10", "port": 22, "username": "alice" },
  { "name": "prod", "host": "192.0.2.20", "port": 22, "username": "bob" }
]
```

## 命令权限

使用 `--whitelist` 和 `--blacklist` 限制各连接允许执行的命令。多个正则表达式用逗号分隔。启用白名单后，前台命令和后台任务都必须先满足以下格式，再由白名单正则完整匹配原文。

- 命令名可包含 Unicode 字母、组合标记、数字及 `_./+@:-`。参数还可在首字符之后包含 `=` 和逗号。
- 使用一个或多个普通空格分隔各项，不允许首尾空格、引号、反斜杠、通配符或 Shell 展开语法。例如，`ls /srv/app` 可参与匹配，`ls "$HOME"` 和 `ls *.log` 会直接被拒绝。

请限制可用选项和路径。白名单无法限制已获准程序自身的功能，避免放行任意解释器或能执行其他命令的选项。需要复杂语法时，请使用固定路径、经过审查的脚本。

白名单示例（仅允许只读型查看命令）：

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

黑名单示例（屏蔽危险命令）：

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

> 注意：黑名单正则默认区分大小写，`^shutdown.*` 拦不住 `Shutdown /a`。上面的示例使用 `[sS]` 等字符组兼容不同 Node.js 版本，无需作用域内联标志 `(?i:模式)`。旧版 Node.js 可能不支持该内联语法，裸 `(?i)` 也不受 JavaScript 正则支持；非法正则会让服务器启动失败。JSON 字符串中的反斜杠需要转义：正则的 `\s` 在 JSON 中写作 `\\s`，用于容忍命令前的空白。
>
> 注意：如果同时指定了白名单和黑名单，系统会先检查命令是否完整匹配白名单，再检查是否命中黑名单，命令必须同时通过两项检查才能被执行。建议在白名单正则中始终显式使用 `^` 和 `$`，便于阅读和审计。需要组合执行多个操作时，请将逻辑放入经过单独审查的脚本，并只允许固定的脚本调用；不要依赖字符串切割来解析 Shell 语法。

## 命令模板

`commandTemplate` 会把每条执行的命令套进一个模板里，适合切换用户（`su`）、放进容器、或经过跳板机的场景。当命令会作为 shell 参数传入时使用 `<quotedCommand>`，需要原样插入时使用 `<command>`；模板会**在目录 `cd` 拼接之后**应用，因此整个 `cd ... && <实际命令>` 都会被包裹起来。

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

当指定目录为 `/data` 执行 `ls /app` 时，实际发送的命令是：

```
su root -c 'cd -- '\''/data'\'' && ls /app'
```

其他常见模板：

```text
sudo bash -c <quotedCommand>
docker exec -i mycontainer sh -c <quotedCommand>
ssh jumphost <quotedCommand>
```

## 非交互式 sudo

仅在可信连接的 JSON 对象中加入以下字段。启动 MCP 服务前通过密钥管理器注入对应环境变量，避免把密码写入命令、配置或工具参数。

```json
{
  "sudo": {
    "passwordEnv": "SSH_MCP_SUDO_PASSWORD_OPS",
    "commands": ["sudo /usr/bin/id -u"]
  }
}
```

用 `execute-command` 原样提交 `sudo /usr/bin/id -u`。正常命令黑白名单仍生效。仅支持无模板、无工作目录的 `exec`，不支持后台任务。程序使用绝对路径，参数按空格分隔，不支持引号、变量或 Shell 表达式。环境变量名使用 `SSH_MCP_SUDO_PASSWORD` 或追加下划线和大写字母、数字。仅当远端 `/usr/bin/sudo` 发出本次提示时，服务才通过无 PTY 的标准输入应答一次。需要 TTY 或多轮认证的 sudo 策略不适用。请在服务端限制 sudoers 权限，避免授权通用解释器或可修改的脚本。此列表只控制密码应答，不替代命令白名单。

## 超时与退出码

`execute-command` 工具支持超时选项，防止命令无限期挂起：

- **timeout**: 单次调用的命令执行超时时间（毫秒，可选）；传入时会覆盖连接配置，未传入时使用对应连接配置或其 30000ms 默认值
- 在 JSON 配置文件里为单个连接设置 `commandTimeoutMs`，可以改掉这个默认值，避免每次调用都手动传 `timeout`（`exec` 模式）
- `shell` 模式对应的配置项是 `shellCommandTimeoutMs`
- 调用参数里的 `timeout` 始终优先于上面两个配置项
- 连接默认启用 SSH keepalive（`keepaliveIntervalMs`: 10000，`keepaliveCountMax`: 3），并使用 `connectionTimeoutMs` 限制连接建立时间
- SFTP 打开和传输操作使用 `sftpTimeoutMs` 控制超时（默认 300000ms）
- `exec` 模式下，同一 SSH 连接连续两次打开命令或 SFTP 通道失败时，若连接空闲，服务会丢弃这条连接。成功打开通道会清零计数。若有其他任务在用，服务会保留连接，待下次打开失败时再检查。
- 仅在确认命令尚未发送（如 PTY 申请被拒）或 SFTP 尚未开始传输时，服务会在新连接上重试一次。后台状态采集失败不会主动重连。收到 `Unable to exec` 时，命令执行状态未知，服务会返回 `retriable: false`，请先检查远端执行结果。
- 错误响应现在包含稳定的 `code`、`message`、`retriable` 字段，便于上层 Agent 处理
- 命令以非零退出码结束时（如 `grep` 无匹配），`execute-command` 在原始输出末尾附上 `[exit code] N`。超时、连接或校验失败会返回上述错误字段。

这对于像 `ping`、`tail -f` 或其他可能阻塞执行的长时间运行进程特别有用。

## 输出限制

会限制单条命令捕获的 `stdout` 和 `stderr` 总量，避免大文件或无限输出耗尽 MCP server 内存：

- 在 JSON 连接配置中使用 `maxOutputBytes` 设置上限，默认值为 `10485760`（10 MiB）
- `maxOutputBytes` 必须是非负整数；设置为 `0` 可禁用限制，但不建议对不受信任的命令禁用
- 输出超过限制时，远端命令会被中止，工具返回 `OUTPUT_LIMIT_EXCEEDED` 错误和已经捕获的截断输出，不会把中止的命令误报为成功
- 当 `pty` 为 `false` 时，成功命令写入 `stderr` 的警告或进度信息会保留在 `[stderr]` 区段中
- `exec` 与 `shell` 两种模式都会应用该限制。区别在于 `exec` 模式只关闭该命令的通道，而 `shell` 模式的通道由该连接上的所有命令共用、远端在中止后仍会继续写入，因此会断开连接（与 shell 模式命令超时的处理一致）

## 后台任务

`execute-command` 会在超时后放弃命令，构建、部署这类长任务应改用后台任务：

- `job-start`：在远端后台启动命令并立即返回 `job_id`。命令与 `execute-command` 一样经过 `commandWhitelist` / `commandBlacklist` 校验
- `job-status`：返回状态（`running` / `exited` / `killed` / `lost`）、退出码、已运行时间和输出。不带 `offset` 时返回输出末尾（`tailBytes`，默认 8192）；带 `offset` 时从该字节继续读，返回里给出 `next offset`，重复轮询只会读到新增内容
- `job-kill`：先 `SIGTERM`，5 秒后仍未退出则 `SIGKILL`，并递归终止子进程
- `job-list`：列出最近的任务及状态
- 任务的状态（命令、输出、pid、退出码）保存在远端 `~/.ssh-mcp-jobs/<id>/`，因此 MCP 重启或 SSH 连接断开都不会丢失；已结束超过 7 天的任务目录会在下次 `job-start` 时清理
- `job-kill` 只会向命令行中带有该任务 id 的进程发信号，避免 pid 被复用后误杀无关进程；此时任务显示为 `lost`
- 远端需要 POSIX `sh`，有 `setsid` 时任务独立成进程组；`shell`（堡垒机）模式同样可用

## 文件与目录

- `read-file`：读取远程文本文件的一个字节范围（`offset`/`length`，默认最多 65536 字节）。返回内容前有 `[bytes] 起-止 of 总大小` 头部，未读完时给出 `next offset`，便于分页。检测到二进制内容（NUL 字节或大量无效 UTF-8）时拒绝并提示改用 `download`
- `write-file`：直接把文本内容写入远程文件（`append: true` 追加，`mode` 指定新建文件权限）。内容不经过 shell，因此引号、`$`、反引号、多行内容都不需要转义
- `upload` / `download` 的路径是目录时会递归传输：远端目录不存在则创建，符号链接等非普通文件会跳过，单次最多 2000 个文件（更大的目录请先打包）。文件逐个传输，路径校验与单文件相同
- 以上均使用 SFTP，受 `allowedLocalPaths` / `allowedRemotePaths` 限制，`shell` 模式下不可用
