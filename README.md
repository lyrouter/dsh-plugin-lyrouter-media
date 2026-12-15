# LYRouter Studio for DeepSeek Harness

在 DeepSeek Harness 里生成图片和视频，把结果连成一张可继续编辑的画布。你可以让 Agent 先出四张不同配色的海报，再选其中一张改图，或把它作为视频首帧。

[安装包](https://www.npmjs.com/package/dsh-plugin-lyrouter-media) · [LYRouter 控制台](https://platform.lyrouter.com) · [更新记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CHANGELOG.md) · [反馈问题](https://github.com/lyrouter/dsh-plugin-lyrouter-media/issues)

![画布示例。选中第三张夕阳海报作为源图，连到右侧改图草稿，底部显示同一缩略图](https://raw.githubusercontent.com/lyrouter/dsh-plugin-lyrouter-media/main/docs/images/canvas.png)

*截图使用本地绘制的示例素材，展示画布操作。模型输出随参数和服务而异。*

## 安装与连接

1. 在 DeepSeek Harness 桌面端打开「插件 → + 添加插件」，选择 npm 官方源或中国大陆镜像源，输入下方包名并安装，完成后点击「立即启用」。
2. 重启客户端，打开新会话和右侧的 **LYRouter Studio**。
3. 在画布内保存 LYRouter API Key，或在 DeepSeek Harness 模型服务商中配置 `https://api.lyrouter.com/v1` 和对应的 Key。已有该服务商的用户可以直接复用。

```text
dsh-plugin-lyrouter-media
```

**要安装指定版本 0.2.1**，请输入 `dsh-plugin-lyrouter-media@0.2.1`。新版本发布后，宿主的供应链安全策略可能暂时自动选择上一版。请先核对来源和版本，或等待观察期结束。详见[安装说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md)。

插件代码按 MIT 许可提供。模型调用需要 LYRouter 账号，生图、视频和提示词润色可能产生费用。先在[控制台](https://platform.lyrouter.com)确认可用模型和价格。请勿把密钥粘贴到聊天消息或公开反馈中。

## 从一张图开始

1. 在左侧对话中输入「用默认模型画一张湖畔帆船海报，暮色，松林，方形构图」，或在画布底部输入提示词并提交。默认生图、改图为 Seedream 5.5，视频为 HappyWan 720P。
2. 双击图片或点击放大按钮预览。多图卡里用方向键切换，点 **设为连线主图** 或卡片右下角的星标确认选择。预览不会改动连线主图。
3. 点击右侧 **+**，选择改图或用作视频首帧。核对底部参考缩略图，再输入「保留帆船和松林，让落日的霞光映在湖面上」。多图输入时可以用 `@` 指代参考素材。
4. 正在生成时，相同输入会锁定。修改提示词、模型或参数可以并行建立对比卡。每次新建生成任务都可能计费。若已生成的视频下载失败，可在原卡重试下载。

![灯箱中预览第三张子图，可逐张对比、缩放、设为连线主图和下载原图](https://raw.githubusercontent.com/lyrouter/dsh-plugin-lyrouter-media/main/docs/images/preview.png)

## 模型和素材

| 用途 | 示例 |
| --- | --- |
| 生图与改图 | Seedream、Gemini、GPT-Image、Qwen Image、MiniMax H3 Image |
| 视频 | HappyWan、Wan、Seedance、Magi-2、MiniMax H3 |
| 提示词润色 | 将文字和所选图片、视频代表帧交给可用的视觉模型 |
| 对话与画布 | Agent 可通过 `lyrouter_canvas_action` 查看节点、创建草稿、连线和自动排版，生成结果可在画布中继续编辑 |

具体能力以账号可用模型和接口为准。常规生成时，插件将 Seedance 2.0 的正时长限制在 4–15s，2.5 限制在 4–30s。Seedance 视频编辑沿用原视频时长。

默认不启用图床。直传仍会把所选素材发给模型服务。需要公网链接时可配置 OSS、COS、S3、R2 或自有 Webhook。**免费临时托管由第三方 tmpfiles.org 提供，可能泄露数据，请勿用于隐私或机密素材。** 每次实际上传前需要确认。详见[数据处理说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/PRIVACY.md)。

## 文档与支持

- [安装、升级与排错](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md) · [参考素材托管](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md) · [七个 Agent 工具](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/tools.md)
- [参与开发](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CONTRIBUTING.md) · [私下报告安全问题](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/SECURITY.md) · [品牌说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/TRADEMARK.md)
- [MIT 许可](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/LICENSE) · [第三方声明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/THIRD_PARTY_NOTICES.md) · [联系 LYRouter](mailto:service@lyrouter.com)
