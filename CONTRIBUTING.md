# 参与开发

使用 Node.js 24 和 pnpm 11.28.5。首次安装按仓库中的锁文件解析依赖。

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm test
```

发布前请运行全部浏览器回归。以下命令在仓库的忽略目录安装测试工具，首次准备需要联网。已有 Chrome 时可直接将 `CHROME_BIN` 设为可执行文件的绝对路径，跳过安装 Chromium 的命令。

```sh
npm install --prefix .internal/studio-ui --no-save --no-package-lock --ignore-scripts playwright@1.62.1
export PLAYWRIGHT_MODULE="$PWD/.internal/studio-ui/node_modules/playwright/index.mjs"
node .internal/studio-ui/node_modules/playwright/cli.js install chromium
pnpm run test:ui
pnpm pack --dry-run
```

- 浏览器测试使用隔离目录和本地模拟服务。开发服务 `pnpm run studio:dev` 默认读写工作区内的画布，请勿在多个进程中同时操作同一个画布文件。
- 宿主逻辑与 Agent 工具在 `src/`，侧栏和画布在 `client/`。构建会重新生成 `dist/`，并从实际打包依赖生成 `THIRD_PARTY_NOTICES.md`。
- 本地排查宿主代码可运行 `pnpm run build:host --sourceMap`。正式打包请重新执行完整构建，避免携带调试文件。
- 测试使用合成数据和模拟上游。新增模型或交互时请补充请求结构、异常分支与重复提交的测试。不要提交凭证、真实用户文件、个人目录或调试输出。
- 提交变更时说明用户影响、复现步骤及测试结果。界面改动请附不含敏感信息的操作截图。安全问题请按 [SECURITY.md](SECURITY.md) 私下反馈。
