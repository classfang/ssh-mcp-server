[返回首页](../../README.md) · [English](../en/connections.md)

# SSH 连接与认证

在运行 MCP 的账户下先验证远端主机身份。遇到主机密钥错误，请检查[主机密钥](reference.md#主机密钥)。每个参数和参数值都要在 `args` 中单独占一项。

[SSH 别名](#ssh-别名) · [私钥](#私钥) · [私钥口令](#私钥口令) · [密码登录](#密码登录) · [多因素认证](#多因素认证) · [Agent 转发](#agent-转发) · [代理连接](#代理连接) · [跳板机与堡垒机](#跳板机与堡垒机) · [自动选择菜单](#自动选择菜单) · [Windows 远端](#windows-远端)

## SSH 别名

如果你已经在 `~/.ssh/config` 配置了主机别名，服务器会自动从中读取连接参数，`mcp.json` 里就不用再写一遍。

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

假设你的 `~/.ssh/config` 包含：

```
Host myserver
    HostName 192.0.2.10
    Port 22
    User ops
    IdentityFile ~/.ssh/id_rsa
```

你也可以指定自定义的 SSH 配置文件路径：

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

**注意**：命令行参数优先级高于 SSH 配置值。例如，如果你指定了 `--port 2222`，它会覆盖 SSH 配置中的端口。

已有多个别名？参见[批量连接主机](configuration.md#多个主机别名)。

## 私钥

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

## 私钥口令

示例只展示参数格式。明文密码和私钥口令可能保存在客户端配置、终端历史或进程列表中。长期使用建议选择 SSH Agent 或[加密存储](configuration.md#加密存储)。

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

## 密码登录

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

## 多因素认证

当 SSH 服务器要求多因素认证（密码 + 私钥 + 2FA 验证码）时启用 `tryKeyboard`。密码和私钥会自动提供；对于非密码提示，请在连接前通过服务端环境变量 `SSH_MCP_2FA_CODE` 提供验证码。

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

**认证流程：**
1. 私钥认证（如果提供）
2. 密码认证（如果提供）
3. 键盘交互式认证通过 `SSH_MCP_2FA_CODE` 提供 2FA 验证码

## Agent 转发

使用 `--host` 时，支持读取 SSH config 中匹配主机的 `ForwardAgent yes/no`。默认关闭。使用 `--forward-agent false` 可强制禁用，`--forward-agent true` 会对所有选中的主机启用。JSON 配置使用布尔值 `"forwardAgent": true`。Agent 来自 `--agent`、`SSH_AUTH_SOCK` 或 Windows OpenSSH Agent 管道。仅配置 `--agent` 用于本地认证，不会自动转发。

只向可信主机转发。远端能使用转发的 Agent 请求签名。解析器不支持完整的 OpenSSH `Match`、条件 Include 语义或自定义 ForwardAgent 套接字。依赖这些条件时请禁用自动转发，并为单独连接明确配置。

## 代理连接

当目标主机只能通过代理访问时，可使用 `--proxy` 配置 SOCKS5、HTTP 或 HTTPS 代理。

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

支持的 URL 格式：

```text
socks://username:password@proxy-host:1080
socks5://username:password@proxy-host:1080
http://username:password@proxy-host:8080
https://username:password@proxy-host:8443
```

HTTP 和 HTTPS 代理通过 `CONNECT` 方法建立到 SSH 服务的隧道，用户名和密码使用 Basic 代理认证。HTTP、HTTPS 未填写端口时分别默认使用 `80`、`443`；SOCKS5 必须填写端口。HTTPS 代理证书使用 Node.js 默认信任链进行验证。

原有 `socksProxy` 配置和 `--socksProxy` 参数继续兼容，但只接受 `socks://` 和 `socks5://`。不要同时配置 `proxy` 和 `socksProxy`。

## 跳板机与堡垒机

`transportMode` 默认是 `exec`。出现下面这些情况时，应该切换到 `shell`：

- SSH 登录成功，但 `exec` 执行命令失败
- 远端必须等登录 banner、profile、环境初始化完成后才能正常执行命令
- 连接目标本质上是堡垒机或只暴露交互式 shell 的设备

两者差异：

- `exec`：支持 `execute-command`、`upload`、`download`
- `shell`：命令通过持久 shell 会话串行执行，内部带命令队列；但**不支持** `upload` / `download`，因为该模式下禁用了 SFTP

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

JSON 配置文件中还可以通过 `shellCommandTimeoutMs` 覆盖 shell 模式下单条命令的默认超时。

## 自动选择菜单

在 JSON 连接中可配置菜单选择流程。例如，等待 `Opt>` 后输入目标名称，再等目标主机的提示符出现。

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

每步按固定文本匹配。空字符串发送回车，省略 `send` 只等待。最多 20 步，共用 `shellReadyTimeoutMs` 菜单超时。菜单结束后才启动 POSIX Shell 探针。请用实际提示符替换示例，不要在菜单中填写密码或验证码。

## Windows 远端

Windows OpenSSH 默认使用 `cmd.exe`。如果 PowerShell 命令中的 JSON 引号丢失，先用原生 SSH 核对默认 Shell。确认已安装 PowerShell 7 后，在远端管理员 PowerShell 中检查并设置 [DefaultShell](https://learn.microsoft.com/windows-server/administration/openssh/openssh-server-configuration)。此项影响所有新 SSH 会话，请记录原值并保留控制台访问。

```powershell
Get-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue
$pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value $pwsh -PropertyType String -Force
```

重新连接，使用 `exec` 且不指定 `directory` 或模板，测试 `'{"name":"中文"}' | ConvertFrom-Json`。MCP 按 UTF-8 解码，若仍乱码，请核对具体程序的输出编码。更换 Shell 无法自动转换旧程序的代码页。若原来没有该值，回滚时删除新增的 `DefaultShell`；否则恢复原值。持久 Shell 探针、后台任务和目录切换仍依赖 POSIX 语法。
