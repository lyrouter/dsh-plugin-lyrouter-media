# 参与开发

使用 Node.js 24 和 pnpm 11.28.5。首次安装按仓库中的锁文件解析依赖。

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm test
pnpm pack --dry-run
```

- 宿主逻辑与 Agent 工具在 `src/`，侧栏和画布在 `client/`。构建会重新生成 `dist/`，并从实际打包依赖生成 `THIRD_PARTY_NOTICES.md`。
- 本地排查宿主代码可运行 `pnpm run build:host --sourceMap`。正式打包请重新执行完整构建，避免携带调试文件。
- 测试使用合成数据和模拟上游。新增模型或交互时请补充请求结构、异常分支与重复提交的测试。不要提交凭证、真实用户文件、个人目录或调试输出。
- 提交变更时说明用户影响、复现步骤及测试结果。界面改动请附不含敏感信息的操作截图。安全问题请按 [SECURITY.md](SECURITY.md) 私下反馈。
