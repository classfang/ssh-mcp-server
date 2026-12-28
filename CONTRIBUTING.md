# 参与 SSH MCP Server 开发

遇到问题时，请先搜索 [Issues](https://github.com/classfang/ssh-mcp-server/issues?q=is%3Aissue)。一般问题可提交缺陷报告或功能建议。涉及安全漏洞时，请按[安全策略](SECURITY.md)私下报告。

## 本地验证

使用 Node.js 20 或更高版本和 npm。在仓库根目录执行以下命令。

```bash
npm ci
npm test
```

`npm test` 先编译 TypeScript，再由 Node.js 自动发现测试。只验证单个模块时可运行以下命令。

```bash
npm run build
node --test test/command-line-parser.test.js
```

完整测试需要 POSIX shell。Windows 上可用 WSL 运行完整测试，原生 Windows 的检查范围见 [CI 配置](.github/workflows/ci.yml)。更多示例见[测试说明](test/README.md)。

## 提交变更

1. 从最新的 `main` 创建分支，一次 PR 聚焦一个问题。修改 `src/` 下的源码，无需提交生成的 `build/`。
2. 修复缺陷时补充能复现问题的测试。修改 SSH 认证、命令规则或文件路径处理时，同时验证允许和拒绝的情况。使用临时目录、模拟连接和测试凭据。
3. 修改用户可见行为时，同步更新 [中文文档](docs/zh-CN) 和 [英文文档](docs/en)。变更依赖时一并提交 `package-lock.json`。
4. 提交信息使用 `类型: 中文说明`，例如 `fix: 修复多主机配置中的路径解析`。常用类型有 `feat`、`fix`、`update`、`refactor`、`docs`、`style` 和 `chore`。
5. 在 PR 中说明变更原因、兼容性影响和实际测试结果。检查 diff、截图和日志，移除凭据、真实地址及个人信息。

## 发布维护

1. 在 npm 包设置中为 `@fangjunjie/ssh-mcp-server` 添加 [GitHub Actions 可信发布者](https://docs.npmjs.com/trusted-publishers/)，仓库使用 `classfang/ssh-mcp-server`，工作流文件名为 `publish.yml`，环境名留空。无需保存长期 npm 令牌。
2. 在同一次变更中更新 `package.json`、锁文件和 `server.json` 的版本（包括 npm 条目）。先运行 `npm test`。在 Actions 中手动运行 [npm publish](https://github.com/classfang/ssh-mcp-server/actions/workflows/publish.yml) 只会测试、打包和预演。
3. 从已合入 `main` 的提交创建正式 GitHub Release。标签须为 `v` 加稳定版包版本，例如 `v2.1.0`。发布 Release 会触发测试，随后通过 OIDC 将同一份已验证的压缩包发布到 npm。单独推送标签或发布预发行版不会上传包。
4. 首次登记 MCP Registry 前，用 `npm view @fangjunjie/ssh-mcp-server@<版本> mcpName` 确认线上版本已包含 `io.github.classfang/ssh-mcp-server`。在对应版本目录按[官方登记指南](https://modelcontextprotocol.io/registry/quickstart)运行 `mcp-publisher login github` 和 `mcp-publisher publish`。Registry 登记独立于 npm 发布，登记后再核对名称和版本。
