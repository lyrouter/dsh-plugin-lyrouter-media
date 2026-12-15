# dsh-plugin-lyrouter-media

**LYRouter 官方 DeepSeek Harness 多模态创作插件**，集成自然语言对话工具与无限连线画布 **LYRouter Studio**。左侧聊天框和右侧画布均可独立完成图片生成、图片编辑与视频生成。

插件可直接复用 DeepSeek Harness 中已配置的 [LYRouter](https://lyrouter.com) API Key，接入 Seedream、Gemini、GPT-Image、Seedance、HappyWan 等主流模型，支持多图融合、局部重绘、8K 超分、首尾帧控制与有声视频生成。

[官方网站](https://lyrouter.com) · [控制台与 API 文档](https://platform.lyrouter.com) · [npm 安装包](https://www.npmjs.com/package/dsh-plugin-lyrouter-media) · [安装与配置](#安装与配置)

---

## 核心特性

1. **自然语言对话创作（DeepSeek Agent）**
   - **对话生图、改图与视频生成**　无需打开画布，直接在聊天框中使用自然语言完成文生图、参考图编辑、文生视频与图生视频。
   - **模型选择与参数设置**　支持查询当前账号可用的模型，在对话中指定模型、画幅、分辨率、生成张数、视频时长等参数，也可使用默认配置。
   - **任务查询与作品保存**　支持查询视频生成进度、下载成片，并将生成的图片和视频保存至本地。

2. **无限连线画布（LYRouter Studio）**
   - **独立生图与视频生成**　在右侧画布中选择「新建生图」或「新建视频」，通过底部创作台输入提示词、选择模型并设置参数，无需通过 Agent 提交任务。
   - **参考素材与可视化连线**　支持拖入本地图片和视频，通过卡片连线指定改图源图、蒙版、视频首帧、尾帧、主体参考图及参考视频。输入 `@` 可直接选取画布素材，支持多图引用与批量连线。
   - **多图预览与并行对比**　支持 2×2 宫格选图、星标指定连线主图、高清大图预览、1:1 原尺寸缩放与原图下载。生成期间自动拦截同一卡片的重复提交，调整提示词、模型或参数后可并行生成新版本。
   - **画布与作品管理**　支持全屏创作、自动整理排版、视频截帧、自定义本地保存目录，以及按图片和视频分类存放。

3. **对话与画布联动**
   - **生成结果实时同步**　通过聊天框生成的图片、视频及任务状态自动同步至右侧画布，可继续改图、生成视频或作为其他任务的参考素材。
   - **画布素材引用**　点击素材卡片上的「引用给 Agent」即可复制文件路径，粘贴至聊天框后可继续通过自然语言编辑。
   - **Agent 画布操作**　支持通过对话查看画布内容、创建图片或视频草稿、连接参考素材、调整布局及删除卡片。

4. **AI 多模态提示词润色**
   - 支持调用具备视觉理解能力的模型，根据文字描述补充构图、光影、风格和运镜细节。
   - 连入参考图片或视频后，可直接根据图片或视频代表帧生成提示词，支持一键还原原词。

5. **主流图像与视频模型**
   - **图像生成与编辑**　Doubao Seedream 5.0 Pro / 5.5、Gemini Nano Banana 3 / 2.1、Gemini 3 Pro Image / 3.1 Flash Image、GPT-Image 2 / 2.5 / 2.6、Qwen Image 2.0、MiniMax H3 Image。默认生图与改图模型为 Seedream 5.5，Nano Banana 3 支持最高 8K 超分。
   - **视频生成**　Qwen HappyWan、Doubao Seedance 2.0 / 2.5、Qwen Wan 3.0、Magi-2、MiniMax H3 / H3 Max。默认使用 HappyWan 720P，支持 2–45 秒或自动时长。Seedance 2.0 常规生成时长为 4–15 秒，2.5 为 4–30 秒，视频编辑沿用源视频时长。
   - 插件根据 LYRouter 账号获取可用模型列表。具体参数、参考素材类型与声音选项以所选模型为准。

6. **凭证管理与参考素材托管**
   - 支持复用 LYRouter 模型服务商凭证，或在画布中单独配置 API Key。自有存储的访问凭证独立管理。
   - 默认不启用图床，直传时所选素材仍会提交给模型服务。需要公网链接时，支持阿里云 OSS、腾讯云 COS、Cloudflare R2、AWS S3 及兼容存储、自定义 Multipart Webhook。
   - **免费临时图床由第三方 tmpfiles.org 提供，存在数据泄漏风险。** 每次上传前均需用户确认。请勿上传证件、人脸、客户资料、未公开设计稿等隐私或机密素材。

---

## 安装与配置

### 1. 在 DeepSeek Harness 客户端安装

1. 打开 DeepSeek Harness 桌面端，进入「插件 → ＋ 添加插件」。
2. 选择中国大陆镜像源或 npm 官方源，输入以下包名。

   ```text
   dsh-plugin-lyrouter-media
   ```

3. 安装完成后点击「立即启用」，重启客户端并新建会话。

### 2. 配置 LYRouter API Key

前往 [LYRouter 控制台](https://platform.lyrouter.com) 获取 API Key，任选以下一种方式配置。

- **方式一　复用模型服务商配置**　在 DeepSeek Harness「设置 → 模型 → 添加模型服务商」中填写服务地址 `https://api.lyrouter.com/v1` 和对应的 API Key。已配置该服务商的用户无需重复设置。
- **方式二　在画布内配置**　打开右侧 LYRouter Studio，在首次使用引导或顶部密钥设置中填写 API Key 并保存。

配置完成后，即可在聊天框或画布中直接使用。插件按 MIT 许可开源，模型调用与 AI 提示词润色可能产生费用，具体价格请查看 LYRouter 控制台。请勿在聊天消息或公开反馈中提交密钥。

---

## 聊天框支持的 7 个 Agent 工具

| 工具名称 | 功能说明 |
| :--- | :--- |
| `lyrouter_generate_image` | 文生图，支持画幅、分辨率、画质与生成张数设置 |
| `lyrouter_edit_image` | 参考图编辑、多图融合、蒙版局部重绘与图像超分 |
| `lyrouter_generate_video` | 文生视频、图生视频、首尾帧控制、参考视频与声音设置 |
| `lyrouter_query_video_task` | 查询视频生成进度并下载 MP4 成片 |
| `lyrouter_list_media_models` | 查询当前账号可用的图像与视频模型及参数 |
| `lyrouter_configure_image_host` | 查看与配置参考素材托管服务 |
| `lyrouter_canvas_action` | 查看画布、创建草稿、连接或断开素材、自动排版及删除卡片 |

---

## 插件升级

升级前建议备份画布、存储配置与本地作品。优先通过 DeepSeek Harness 插件页更新。如客户端仅提供卸载和安装入口，可卸载旧版后按包名重新安装，保留原工作区。

受镜像同步及客户端安装策略影响，新版本发布后按包名安装可能暂时选中上一版。重启后可在「插件 → 已安装插件」中核对当前版本。

[安装、升级与常见问题](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md) · [更新记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CHANGELOG.md)

## 技术支持与反馈

- [LYRouter 官网](https://lyrouter.com) · [控制台与 API 文档](https://platform.lyrouter.com) · [service@lyrouter.com](mailto:service@lyrouter.com)
- [问题反馈](https://github.com/lyrouter/dsh-plugin-lyrouter-media/issues) · [安全问题报告](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/SECURITY.md) · [参考素材托管](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md) · [数据处理说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/PRIVACY.md)
- [参与开发](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CONTRIBUTING.md) · [MIT 许可](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/LICENSE) · [品牌说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/TRADEMARK.md) · [第三方声明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/THIRD_PARTY_NOTICES.md)
