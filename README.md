# LYRouter Studio

LYRouter Studio 是 [LYRouter](https://lyrouter.com) 为 DeepSeek Harness 推出的官方多模态创作插件。**在聊天框和画布中，都可以直接生图、改图、生视频。**

插件可直接复用 DeepSeek Harness 中已配置的 LYRouter API Key，支持 Seedream、Gemini、GPT-Image、Seedance、HappyWan 等主流模型。你可以在聊天框里用自然语言描述需求，也可以在画布上自行选择模型、添加参考素材、设置参数，独立完成创作。

[官方网站](https://lyrouter.com) · [控制台与 API 文档](https://platform.lyrouter.com) · [npm 安装包](https://www.npmjs.com/package/dsh-plugin-lyrouter-media) · [安装与配置](#安装与配置) · [更新记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CHANGELOG.md)

---

## 核心特性

### 1. 在聊天框中创作

- **对话生图、改图与视频生成**　无需打开画布，直接在对话中完成文生图、参考图编辑、文生视频和图生视频。
- **模型选择与参数设置**　可以让 DeepSeek 列出当前账号可用的模型，也可以直接指定模型、画幅、分辨率、生成张数和视频时长。
- **任务查询与作品保存**　可在对话中查询视频进度、下载成片。生成的图片和视频会自动保存到本地。

### 2. 在无限画布上创作

- **独立生图与生视频**　在画布底部选择「生图」或「生视频」，输入提示词，选好模型和参数即可生成。切换时可沿用同一段提示词，各模型分别记住自己的参数。
- **参考素材与连线**　可拖入本地图片和视频，粘贴一张或多张图片，或输入 `@` 引用画布上的素材。通过连线指定改图源图、蒙版、视频首尾帧和主体参考图。
- **多图对比与高清预览**　双击图片查看原图，在不同作品和宫格子图之间切换。可直接用正在预览的图片改图、做视频，或复制、下载原图。
- **并行创作与版本对比**　生成过程中，修改提示词、模型或参数即可并行生成新版本。点击「整理排版」，原图、改图和衍生视频会按生成关系排列。

### 3. 聊天与画布联动

- **作品实时同步**　在聊天框里生成的图片、视频和任务状态会同步到画布。比如，在对话中生成一张商品海报，就可以在画布上点击「改图」尝试不同的背景和配色。选好喜欢的版本，再点「生视频」，用它作为首帧制作产品短片。
- **把画布素材交给 DeepSeek**　点击卡片上的「引用给 Agent」复制素材路径，粘贴到聊天框即可继续描述修改要求。
- **用对话操作画布**　可请 DeepSeek 查看画布、创建草稿、连接参考素材或整理布局。详见 [7 个 Agent 工具](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/tools.md)。

### 4. AI 提示词润色与看图写词

- **AI 润色**　根据创作意图补充构图、光影、材质和运镜细节。支持自动识别，也可选择商业广告海报、极简图标、微缩景观、写实摄影、电影运镜等 10 种创作方向。
- **看图写词**　连入参考图片或视频，留空提示词，点击「看图写词」，即可根据图片或视频代表帧生成描述。润色后可以一键还原原词。

### 5. 图像与视频模型

| 用途 | 支持的模型系列 | 默认模型 |
| --- | --- | --- |
| 生图与改图 | Doubao Seedream 5.0 Pro / 5.5、Gemini Nano Banana 3 / 2.1、Gemini 3 Pro Image / 3.1 Flash Image、GPT-Image 2 / 2.5 / 2.6、Qwen Image 2.0、MiniMax H3 Image | Seedream 5.5 |
| 视频生成 | Qwen HappyWan、Wan 3.0、Doubao Seedance 2.0 / 2.5、Magi-2、MiniMax H3 / H3 Max | HappyWan 720P |

- **图像创作**　支持多图融合、蒙版局部重绘和高清放大。使用 Gemini Nano Banana 3 可将图片超分至最高 8K。
- **视频创作**　支持首尾帧控制、参考视频和有声视频生成。HappyWan 支持 2–45 秒或自动时长。Seedance 2.0 常规生成时长为 4–15 秒，2.5 为 4–30 秒，视频编辑沿用源视频时长。
- 插件自动获取当前账号可用的模型。具体功能以所选模型为准，可选水印默认关闭。

### 6. 参考素材与作品管理

- **LYRouter 官方免费素材库**　复用已有的 LYRouter API Key，无需另配图床。新安装默认使用「智能自动」，参考图优先整组直传。当参考图合计超过 12 MiB、组内已有 HTTPS 链接或模型要求使用链接时，插件会将需要托管的本地素材上传至素材库，整组以链接提交。仅支持直传的模型仍使用直传。
- **自选托管方式**　可在「参考素材托管」中选择「仅直传」，或使用阿里云 OSS、腾讯云 COS、Cloudflare R2、Amazon S3 及兼容存储、自定义 Webhook。详见[托管规则与免费额度](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md)。
- **本地保存**　作品默认保存在提交任务时所在工作区的 `outputs/lyrouter` 目录。可在画布的「存储」中修改保存位置，按图片和视频分类存放。
- **视频任务恢复**　查询或下载中断后，已有任务号的视频可以在原卡继续查询或重新下载，无需重新生成。

---

## 安装与配置

### 1. 安装插件

打开 DeepSeek Harness 桌面端，进入「插件 → ＋ 添加插件」，选择中国大陆镜像源或 npm 官方源，输入以下包名并安装。

```text
dsh-plugin-lyrouter-media
```

安装完成后点击「立即启用」。如果暂时看不到插件入口，请完全退出并重新打开客户端。

### 2. 配置 LYRouter API Key

已在 DeepSeek Harness 配置 LYRouter 模型服务商的用户，可直接复用已有的 API Key。

首次使用请前往 [LYRouter 控制台](https://platform.lyrouter.com) 获取 API Key，任选一种方式配置。

- **在画布中配置**　打开「LYRouter Studio」，在首次使用引导或顶部密钥设置中填写 API Key 并保存。
- **在 DeepSeek Harness 中配置**　进入「设置 → 模型 → 添加模型服务商」，填写服务地址 `https://api.lyrouter.com/v1` 和对应的 API Key。

### 3. 开始创作

- **使用聊天框**　打开会话，直接告诉 DeepSeek 你想生成什么图片或视频。
- **使用画布**　在当前会话中点击左侧「LYRouter Studio」，画布会在对话右侧打开。也可以从右侧边栏进入，或切换到全屏创作。

插件按 MIT 许可开源。官方素材库提供账号共享的免费额度，生图、改图、生视频及 AI 润色可能产生费用，具体价格以控制台为准。请勿将 API Key 粘贴到聊天消息或公开反馈中。

## 插件更新

打开 DeepSeek Harness 的「插件 → 已安装插件」，找到 LYRouter Studio（`dsh-plugin-lyrouter-media`）。有新版本可用时，插件旁会显示更新提示，**直接点击「更新」即可，无需卸载重装。**

画布也会提示新版本，点击顶部的「检查更新」可手动查询。更新完成后，可在插件详情中查看「当前版本」。本地压缩包或目录安装的用户请参阅[安装与更新说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md)。

## 文档与支持

- [安装与常见问题](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md) · [参考素材托管](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md) · [数据处理说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/PRIVACY.md)
- [问题反馈](https://github.com/lyrouter/dsh-plugin-lyrouter-media/issues) · [安全问题报告](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/SECURITY.md) · [service@lyrouter.com](mailto:service@lyrouter.com)
- [参与开发](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CONTRIBUTING.md) · [MIT 许可](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/LICENSE) · [品牌说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/TRADEMARK.md) · [第三方声明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/THIRD_PARTY_NOTICES.md)
