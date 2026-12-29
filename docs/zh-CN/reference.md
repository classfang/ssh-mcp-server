[返回首页](../../README.md) · [English](../en/reference.md)

# 部署与安全参考

从 1.x 升级时，先确认 Node.js 版本和主机密钥，再检查远端目录权限。

[运行环境与协议](#运行环境与协议) · [主机密钥](#主机密钥) · [SFTP 路径限制](#sftp-路径限制) · [HTTP 接入](#http-接入) · [部署检查](#部署检查) · [命令行参数](#命令行参数)

## 运行环境与协议

需要 Node.js 20 或更高版本。stdio 和 Streamable HTTP 支持 MCP 2026-07-28，旧版客户端仍可使用 `initialize`。新版客户端应使用 SDK 发送带协议版本、客户端信息和能力声明的 `server/discover` 请求。

## 主机密钥

默认读取运行 MCP 的账户下的 `~/.ssh/known_hosts`。主机未知、密钥不匹配或文件不可读时，连接会在用户认证前终止。

通过服务器控制台或管理员获取主机公钥指纹。例如，在可信服务器控制台执行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`。请核对实际协商的密钥类型，再用 OpenSSH 建立已验证的记录。代理连接也校验最终目标主机。

- 默认查找实际主机名或 IP，非 22 端口使用 `[host]:port`。支持明确主机名列表和 OpenSSH 哈希条目，不支持通配符授权或主机证书 CA。
- 单机参数和 `config add` 可用 `--host-key-fingerprint`，JSON 或多机配置为每台主机设置 `hostKeyFingerprint`。填入完整的 `SHA256:` 指纹，不带末尾的 `=`。指定后只信任该指纹，失配时不会回退到文件。轮换主机密钥时请重新核验后更新配置。

### 首次验证主机

用运行 MCP 的同一账户打开终端，使用与 MCP 配置一致的主机地址和端口。默认端口用 `ssh ops@192.0.2.10`，如果端口是 2222，则用 `ssh -p 2222 ops@192.0.2.10`。请替换示例中的用户名、地址和端口。

首次连接时，[OpenSSH](https://man.openbsd.org/ssh.1#VERIFYING_HOST_KEYS) 可能在终端显示以下提示。MCP 客户端不会代你确认。

```text
The authenticity of host '192.0.2.10 (192.0.2.10)' can't be established.
ED25519 key fingerprint is SHA256:...
Are you sure you want to continue connecting (yes/no/[fingerprint])?
```

1. 将终端显示的完整指纹与管理员提供的指纹或可信服务器控制台上的指纹核对。如果不一致或无法确认，输入 `no` 并停止连接。
2. 确认一致后输入 `yes`，OpenSSH 会将主机公钥保存到 `~/.ssh/known_hosts`。
3. 登录成功后输入 `exit` 退出，再回到 MCP 客户端重试。

## SFTP 路径限制

配置 `allowedRemotePaths` 时请填写真实目录。服务端须支持 REALPATH 和 LSTAT。已有目标校验真实路径，新建目标校验真实父目录，拒绝向末级符号链接写入。目录递归同样受限。校验与打开文件是分开的操作，若其他进程能同时替换目录，请在服务端通过专用账户、权限或 chroot 隔离。该限制仅适用于 SFTP，不限制远程命令。

## HTTP 接入

进程默认使用 stdio，现有 `command` / `args` 配置保持可用。需要客户端通过 URL 连接时，用 `--mcp-transport http` 把同一进程跑成 MCP Streamable HTTP 服务，端点默认是 `http://127.0.0.1:3000/mcp`。

先在本机启动服务。令牌放在环境变量里，避免出现在进程参数中：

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

MCP 客户端配置 URL：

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

`--http-token` 与 `SSH_MCP_HTTP_TOKEN` 同时设置时，以命令行参数为准。未设置令牌时只建议绑定 `127.0.0.1`。监听 `0.0.0.0` 或其他非本机地址时，任何能访问该端口的客户端都可以执行远程命令，启动日志会给出警告。

服务按监听地址和实际端口校验 Host。监听 `0.0.0.0` 或 `::` 时，使用当前连接到达的本机 IP。回环地址也接受 `localhost`、`127.0.0.1` 和 `[::1]`。客户端可以省略 Origin。直接连接默认只接受同源 HTTP 来源，不可信的 Host 或 Origin 会收到 403。

反向代理保留外部 Host、容器映射端口或使用自定义域名时，按服务实际收到的 Host 添加配置。例如，代理保留 `mcp.example.com` 并终止 HTTPS，浏览器发送 `Origin: https://mcp.example.com`，请追加以下参数。

```bash
--http-allowed-hosts mcp.example.com --http-allowed-origins https://mcp.example.com
```

两项独立生效，均不支持通配符。来源只包含协议、主机和非默认端口，不带路径或尾部斜杠。额外允许的 Host 不自动授权来源。来源校验不会开启 CORS，也不能替代令牌认证。

## 部署检查

- **命令白名单**：*强烈建议* 使用 `--whitelist` 选项来限制可执行的命令集合。如果没有白名单，任何命令都可以在远程服务器上执行，这可能带来重大的安全风险。
- **私钥安全**：服务器会将 SSH 私钥读入内存。请确保运行 `ssh-mcp-server` 的机器是安全的。不要将服务器暴露给不受信任的网络。
- **HTTP 端点**：HTTP 模式默认只监听 `127.0.0.1`。对外网卡监听时请配置 `--http-token` 或 `SSH_MCP_HTTP_TOKEN`。令牌相当于远程命令执行的钥匙，使用长随机字符串，并优先放在环境变量中。
- **拒绝服务攻击 (DoS)**：服务器没有内置的速率限制。攻击者可能通过向服务器发送大量连接请求或大文件传输来发起 DoS 攻击。建议在具有速率限制功能的防火墙或反向代理后面运行服务器。
- **路径遍历**：服务器内置了对本地文件系统路径遍历攻击的保护。但是，仍然需要注意在 `upload` 和 `download` 命令中使用的路径。
- **本地传输范围**：未配置时，上传和下载仅允许访问服务进程的工作目录。从 2.0.4 起，`--allowed-local-paths` 或配置文件中的 `allowedLocalPaths` 会替换默认范围。例如，`["/srv/transfer"]` 仅允许该目录及其子目录。要同时允许工作目录，请显式写成 `["/srv/transfer", "."]`。空列表 `[]` 禁止本地上传和下载。
- **远端传输范围**：SFTP upload/download 接受 POSIX 绝对路径（如 `/var/log/app.log`）和 Windows 盘符绝对路径（如 `C:/Users/foo/bar.txt`，自动归一化为正斜杠）。未配置 `allowedRemotePaths`（或 `--allowed-remote-paths`）时，任意远端路径都允许，但启动时会打印警告。强烈建议显式配置 `allowedRemotePaths` 白名单，避免模型被 prompt 注入后读写 `~/.ssh/authorized_keys`、`/etc/sshd_config` 之类敏感文件。

## 命令行参数

```bash
npx -y @fangjunjie/ssh-mcp-server --help
```

```text
选项:
  --config-file       连接配置文件（JSON 或加密存储）
  --config-key        加密存储密钥文件路径或密钥
  --host-key-fingerprint  单台主机的 SHA256 指纹
  --forward-agent <true|false>  是否转发 SSH Agent
  --ssh-config-file   SSH 配置文件路径（默认: ~/.ssh/config）
  --ssh               SSH 连接配置（可以是 JSON 字符串或旧格式）
  -h, --host          SSH 服务器主机地址或 SSH 配置中的别名（逗号分隔多值进入多连接模式）
  -p, --port          SSH 服务器端口
  -u, --username      SSH 用户名
  -w, --password      SSH 密码
  -k, --privateKey    SSH 私钥文件路径
  -P, --passphrase    私钥密码（如果有的话）
  -a, --agent         SSH agent socket 路径
  --try-keyboard      启用键盘交互式认证以支持 2FA/MFA（默认: false）
  -W, --whitelist     命令白名单，以逗号分隔的正则表达式
  -B, --blacklist     命令黑名单，以逗号分隔的正则表达式
  --proxy             代理地址，支持 SOCKS5、HTTP 和 HTTPS
  -s, --socksProxy    旧版 SOCKS5 代理地址（兼容参数）
  --allowed-local-paths   上传和下载允许的本地目录，逗号分隔，替换默认工作目录范围
  --allowed-remote-paths  SFTP upload/download 允许访问的远端路径（POSIX 绝对路径或 Windows 盘符绝对路径，如 /var/log 或 C:/Users），逗号分隔
  --transport-mode    SSH transport 模式: exec 或 shell（默认: exec）
  --shell-ready-timeout   shell 就绪探测超时，单位毫秒（默认: 10000）
  --command-template  命令模板；shell 参数用 <quotedCommand>，原样插入用 <command>
  --pty <true|false>  为命令执行分配伪终端（默认: true）
  --pre-connect       启动时预连接所有配置的 SSH 服务器
  --mcp-transport     MCP 客户端传输：stdio 或 http（默认: stdio）
  --http-host         HTTP 监听地址（默认: 127.0.0.1）
  --http-port         HTTP 监听端口（默认: 3000，0 表示由系统分配）
  --http-path         HTTP 端点路径（默认: /mcp）
  --http-allowed-hosts    额外允许的 Host，按请求头填写端口，逗号分隔
  --http-allowed-origins  额外允许的 HTTP(S) 来源，逗号分隔
  --http-token        HTTP Bearer 令牌；未传时读取环境变量 SSH_MCP_HTTP_TOKEN
  --version, -v       打印包版本
  --help              打印帮助信息
```
