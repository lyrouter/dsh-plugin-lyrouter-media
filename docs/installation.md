# 安装、升级与排错

在 DeepSeek Harness 桌面端选择「插件 → + 添加插件」，输入 `dsh-plugin-lyrouter-media`。重启客户端并打开新会话，查看右侧 LYRouter Studio。安装前可核对 [npm 版本](https://www.npmjs.com/package/dsh-plugin-lyrouter-media?activeTab=versions) 与 [发布记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/releases)。

## 首次配置

登录 [LYRouter 控制台](https://platform.lyrouter.com)，取得 API Key。使用画布内的密钥设置，或在宿主添加地址为 `https://api.lyrouter.com/v1` 的服务商。可以先请 Agent 列出可用的媒体模型，确认账号与连接。生成和提示词润色可能计费。

## 升级

先备份画布、存储配置及作品。使用插件页提供的更新操作。若当前客户端只有卸载和安装入口，卸载后按包名重新添加，不要同时清除工作区。重启后核对版本。国内镜像可能延迟，版本未更新时可等同步完成或使用 npm 官方源。

## 常见问题

- **找不到画布**　确认插件已启用，完全退出客户端后重新打开并新建会话。
- **安装时提示找不到 .dsh-vendor**　检查已有本地插件的目录是否已被移走。在插件管理中恢复或移除失效的本地依赖后重试，保留其他插件和工作区。
- **看不到期望模型**　核对服务商地址、凭证、账号权限和模型列表。反馈时请隐藏密钥。
- **需要公网 URL**　参阅[参考素材托管](image-host.md)。只有在了解文件去向后再开启托管。
- **没有得到预期参考图**　确认源卡星标及目标卡底部缩略图。切换主图仅影响后续新建的连接，旧连接请手动调整。
- **视频仍在生成或下载失败**　保留原卡与任务号，优先在原卡重试查询或下载，避免重复提交。
