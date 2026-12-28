<div align="center">

<img src="images/ssh-mcp-server-logo-v3.webp" alt="ssh-mcp-server" width="124">

# SSH MCP Server

让 MCP 客户端通过 SSH 执行命令、读写文件和管理后台任务。

[![npm](https://img.shields.io/npm/v/@fangjunjie/ssh-mcp-server)](https://www.npmjs.com/package/@fangjunjie/ssh-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/@fangjunjie/ssh-mcp-server)](https://www.npmjs.com/package/@fangjunjie/ssh-mcp-server)
[![GitHub Stars](https://img.shields.io/github/stars/classfang/ssh-mcp-server)](https://github.com/classfang/ssh-mcp-server)
[![CI](https://github.com/classfang/ssh-mcp-server/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/classfang/ssh-mcp-server/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)

中文 · [English](README_EN.md) · [配置指南](#配置指南) · [版本记录](https://github.com/classfang/ssh-mcp-server/releases)

</div>

## 快速开始

需要 **Node.js 20+** 和一个支持 stdio 的 MCP 客户端。下面以私钥登录为例。已有 SSH 别名或使用密码？直接查看 [SSH 别名](docs/zh-CN/connections.md#ssh-别名)或[密码登录](docs/zh-CN/connections.md#密码登录)。

### 1. 确认 SSH 连接

在运行 MCP 的账户下执行以下命令。将 `ops`、`server.example.com` 和私钥路径换成你的实际值。

```bash
ssh -i ~/.ssh/id_ed25519 ops@server.example.com
```

首次连接时，先向管理员核对指纹，再确认保存并退出 SSH。**从 2.0 起**，服务默认检查 `~/.ssh/known_hosts`。如果只有 IP、用户名和密码，还需先[验证主机](docs/zh-CN/reference.md#首次验证主机)，或[指定可信指纹](docs/zh-CN/reference.md#主机密钥)。

### 2. 添加 MCP 服务

在客户端的 MCP 配置中添加 `ssh`。如果已有 `mcpServers`，只合并其中的 `ssh` 条目。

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

示例只允许执行 `whoami`，并把 SFTP 读写范围限定在 `/srv/app`。请换成实际授权的目录。命令白名单和文件权限分别生效，详见[命令权限](docs/zh-CN/operations.md#命令权限)和[路径限制](docs/zh-CN/reference.md#sftp-路径限制)。

### 3. 验证连接

重载客户端配置后，向助手发送以下请求。

> 调用 `list-servers` 列出连接，再用 `execute-command` 执行 `whoami`。

默认在第一次执行命令时建立 SSH 连接。列表里最初显示 `disconnected` 属于正常现象。按示例配置，命令应返回 `ops`。

## 配置指南

| 想做什么 | 从这里开始 |
| --- | --- |
| 连接服务器 | [私钥](docs/zh-CN/connections.md#私钥) · [多因素认证](docs/zh-CN/connections.md#多因素认证) · [Agent 转发](docs/zh-CN/connections.md#agent-转发) · [代理](docs/zh-CN/connections.md#代理连接) |
| 连接特殊环境 | [跳板机](docs/zh-CN/connections.md#跳板机与堡垒机) · [自动选择菜单](docs/zh-CN/connections.md#自动选择菜单) · [Windows 引号和乱码](docs/zh-CN/connections.md#windows-远端) |
| 管理连接 | [多主机配置](docs/zh-CN/configuration.md) · [加密存储与迁移](docs/zh-CN/configuration.md#加密存储) · [配置助手](skills/ssh-mcp-helper/SKILL.md) |
| 控制命令执行 | [命令模板](docs/zh-CN/operations.md#命令模板) · [非交互式 sudo](docs/zh-CN/operations.md#非交互式-sudo) · [超时](docs/zh-CN/operations.md#超时与退出码) · [输出限制](docs/zh-CN/operations.md#输出限制) |
| 部署服务 | [HTTP 接入](docs/zh-CN/reference.md#http-接入) · [协议兼容性](docs/zh-CN/reference.md#运行环境与协议) · [安全检查](docs/zh-CN/reference.md#部署检查) · [命令行参数](docs/zh-CN/reference.md#命令行参数) |

## 工具一览

| 用途 | MCP 工具 |
| --- | --- |
| [查看连接](docs/zh-CN/operations.md#查看连接) | `list-servers` |
| [执行命令](docs/zh-CN/operations.md#超时与退出码) | `execute-command` |
| [读写文本](docs/zh-CN/operations.md#文件与目录) | `read-file`、`write-file` |
| [传输文件或目录](docs/zh-CN/operations.md#文件与目录) | `upload`、`download` |
| [管理后台任务](docs/zh-CN/operations.md#后台任务) | `job-start`、`job-status`、`job-list`、`job-kill` |

多台主机用 [`connectionName`](docs/zh-CN/configuration.md#指定目标主机) 指定目标。`shell` 模式不支持 SFTP 文件操作。

## 反馈与交流

[贡献指南](CONTRIBUTING.md) · [私下报告安全漏洞](SECURITY.md)

遇到问题可以[提交 Issue](https://github.com/classfang/ssh-mcp-server/issues)，也可以扫码加入微信群。请先从日志和配置中删除凭据。

<img src="images/wechat.jpg" alt="微信群二维码" width="180">

## Star 历史

[![Star History](https://api.star-history.com/svg?repos=classfang/ssh-mcp-server&type=Date)](https://www.star-history.com/#classfang/ssh-mcp-server&Date)
