# 安全漏洞报告

发现可能导致未授权命令执行、文件越权读写、凭据泄露或主机验证失效的问题，请通过 [GitHub 私密漏洞报告](https://github.com/classfang/ssh-mcp-server/security/advisories/new) 联系维护者。请勿在公开 Issue、PR 或讨论区披露漏洞细节。

## 报告内容

- 受影响的包版本或提交、Node.js 版本和操作系统。
- 使用的 MCP 传输方式（stdio 或 HTTP）、SSH 模式（exec 或 shell）和必要的配置条件。
- 在隔离测试环境中的最小复现步骤、预期行为、实际结果及影响范围。
- 如已验证，请说明临时缓解措施和修复建议。

请使用虚构的主机名和测试数据。即使是私密报告，也请移除密码、令牌、私钥、验证码、代理凭据及可识别内部环境的日志。若凭据已经公开，请立即撤销或轮换相关凭据。

## 版本与披露

请注明实际受影响的版本。可在隔离环境中对照[最新稳定版](https://github.com/classfang/ssh-mcp-server/releases/latest)复测。无法复测时也可直接报告。请通过私密报告与维护者协调修复和公开时间。

一般配置问题请参阅[部署与安全参考](docs/zh-CN/reference.md)或[故障排查](https://github.com/classfang/ssh-mcp-server/wiki/故障排查)。

## Reporting in English

[Report a vulnerability privately](https://github.com/classfang/ssh-mcp-server/security/advisories/new). Include the affected version, platform, transport, minimal reproduction and impact. Remove all credentials and sensitive data. Please coordinate disclosure with the maintainers before posting details publicly.
