# 安装、升级与排错

已安装 LYRouter Studio 的用户可直接在[插件管理中更新](#升级)，无需重新添加插件。

首次安装时，在 DeepSeek Harness 桌面端选择「插件 → + 添加插件」，输入 `dsh-plugin-lyrouter-media` 并安装。点击「立即启用」，重启客户端并打开新会话，查看右侧 LYRouter Studio。安装前可核对 [npm 版本](https://www.npmjs.com/package/dsh-plugin-lyrouter-media?activeTab=versions) 与 [发布记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/releases)。

## 如何确认安装的版本

安装后在「插件 → 已安装插件」打开详情，查看「当前版本」。新装时，使用包名会由宿主选择符合安装策略的版本。对新发布的包，可能暂时选中上一版。镜像显示的最新版本与客户端实际选中的版本可能不同。

- 新版本处于观察期时，可等观察期结束再安装。pnpm 的 [minimumReleaseAge](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) 默认值为 1440 分钟，客户端可调整。
- 已核对发布来源且需要 0.2.1 时，在「添加插件」输入 `dsh-plugin-lyrouter-media@0.2.1`，确认版本后点击「立即启用」。在本次测试的 DeepSeek Harness Web 环境中，指定版本会将该版本记为观察期例外。请遵守组织的安装策略，无需全局关闭安全设置。

## 首次配置

登录 [LYRouter 控制台](https://platform.lyrouter.com)，取得 API Key。使用画布内的密钥设置，或在宿主添加地址为 `https://api.lyrouter.com/v1` 的服务商。可以先请 Agent 列出可用的媒体模型，确认账号与连接。生成和提示词润色可能计费。

## 升级

1. 打开 DeepSeek Harness 的「插件 → 已安装插件」，找到 LYRouter Studio（`dsh-plugin-lyrouter-media`）。
2. 有新版本可用时，插件旁会显示更新提示。直接点击 **「更新」** 即可，无需卸载重装。
3. 更新完成后，打开插件详情，核对「当前版本」。

如果新版本刚发布，受镜像同步或客户端安装策略影响，更新提示可能稍后才会出现。升级前建议备份画布、存储配置和本地作品。

## 常见问题

- **找不到画布**　确认插件已启用，完全退出客户端后重新打开并新建会话。
- **安装时提示找不到 .dsh-vendor**　检查已有本地插件的目录是否已被移走。在插件管理中恢复或移除失效的本地依赖后重试，保留其他插件和工作区。
- **看不到期望模型**　核对服务商地址、凭证、账号权限和模型列表。反馈时请隐藏密钥。
- **需要公网 URL**　参阅[参考素材托管](image-host.md)。只有在了解文件去向后再开启托管。
- **没有得到预期参考图**　确认源卡星标及目标卡底部缩略图。切换主图仅影响后续新建的连接，旧连接请手动调整。
- **视频仍在生成或下载失败**　保留原卡与任务号，优先在原卡重试查询或下载，避免重复提交。
