[返回首页](../../README.md) · [English](../en/configuration.md)

# 多主机与配置管理

为每台服务器指定唯一名称，调用工具时用 `connectionName` 选择目标。如果各台主机权限不同，建议使用配置文件。如果已经在 SSH config 中设置别名，可以直接传入多个别名。

[配置文件](#配置文件) · [内联 JSON](#内联-json) · [旧版参数](#旧版参数) · [多个主机别名](#多个主机别名) · [指定目标主机](#指定目标主机) · [加密存储](#加密存储)

## 配置文件

创建 JSON 配置文件（例如 `ssh-config.json`）：

**数组格式：**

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

**对象格式：**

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

然后使用 `--config-file` 参数：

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

## 内联 JSON

可以直接传递 JSON 格式的配置字符串：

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

## 旧版参数

对于密码中不包含特殊字符的简单情况，仍可使用旧格式：

```bash
npx @fangjunjie/ssh-mcp-server \
  --ssh "name=dev,host=192.0.2.10,port=22,user=alice,password=xxx" \
  --ssh "name=prod,host=192.0.2.20,port=22,user=bob,password=yyy"
```

> **⚠️ 注意**：旧格式在处理包含特殊字符（如 `=`、`,`、`{`、`}`）的密码时可能会有问题。如果密码包含特殊字符，请使用配置文件或内联 JSON。

## 多个主机别名

`--host` 支持逗号分隔多个主机，进入多连接模式：每个主机作为独立连接，连接名为主机值本身；单值 `--host` 行为不变（连接名仍为 `default`）。每个主机独立套用与单主机相同的合并规则——命中 SSH config 别名则展开 HostName/Port/User/IdentityFile，命令行参数逐字段覆盖。适合多台主机都已在 `~/.ssh/config` 中配好的场景，无需编写任何 JSON：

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

认证解析按是否提供 CLI 认证参数（`--password`/`--privateKey`/`--agent`）分两种模式：

- **未提供**：每个别名独立从 SSH config 解析认证（该别名的 IdentityFile 优先，其次 `~/.ssh` 默认身份文件回退，最后 SSH agent）
- **提供**：全部主机共享该 CLI 认证，SSH config 的 IdentityFile 不参与（别名与裸 IP 行为一致，仅地址展开不同）；`--passphrase` 作为密钥解密口令可共享

其余 CLI 策略参数（`--pty`、`--whitelist`、超时等）作为进程级默认值共享给全部主机，无需逐服务器重复。任一主机缺用户名或认证来源时，启动即报错并列出该主机。需要为不同主机配置不同的策略（端口、白名单、超时等）时，请使用配置文件。

## 指定目标主机

调用 MCP 工具时，通过 `connectionName` 参数指定目标连接名称，未指定时使用默认连接。

示例（在 `prod` 连接上执行命令）：

```json
{
  "tool": "execute-command",
  "params": {
    "cmdString": "ls -al",
    "connectionName": "prod"
  }
}
```

示例（带超时选项的命令执行）：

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

## 加密存储

加密存储使用 AES-256-GCM。请单独保管密钥，避免和密文一起分享。`import` 不会删除原始明文文件，`export` 生成的备份也包含明文凭据。

```bash
# 创建空的加密存储(同时生成密钥文件,默认在 ~/.ssh-mcp-server.key)
npx -y @fangjunjie/ssh-mcp-server config init --file ~/.ssh-mcp-server.enc

# 新增连接(省略 --password 时交互输入;--force 覆盖同名)
npx -y @fangjunjie/ssh-mcp-server config add --file ~/.ssh-mcp-server.enc --name prod --host 10.0.0.5 --username ops --password '...'

# 列出连接(默认脱敏,--show-secrets 显示明文凭据)
npx -y @fangjunjie/ssh-mcp-server config list --file ~/.ssh-mcp-server.enc
npx -y @fangjunjie/ssh-mcp-server config remove --file ~/.ssh-mcp-server.enc prod

# 与明文 JSON 双向迁移(支持数组或对象格式)
npx -y @fangjunjie/ssh-mcp-server config import --in ssh-config.json --file ~/.ssh-mcp-server.enc
npx -y @fangjunjie/ssh-mcp-server config export --file ~/.ssh-mcp-server.enc --out backup.json
```

导出会创建新的明文文件，不能覆盖已有文件。导入会替换目标存储中的全部连接，已有存储须先用当前密钥解密成功。设置了 `SSH_MCP_CONFIG_KEY` 且未指定 `--key` 时，初始化直接使用环境变量，不生成默认密钥文件。

启动服务时 `--config-file` 直接指向加密存储即可，密文格式按文件头自动识别；密钥来源优先级为 `--config-key <keyfile|literal>` > 环境变量 `SSH_MCP_CONFIG_KEY` > 默认密钥文件 `~/.ssh-mcp-server.key`。密钥材料既可以是 64 位十六进制原始密钥（`config init` 生成），也可以是任意口令（经 scrypt 派生）。

```bash
npx -y @fangjunjie/ssh-mcp-server --config-file ~/.ssh-mcp-server.enc --config-key ~/.ssh-mcp-server.key
```
