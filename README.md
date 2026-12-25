# LYRouter Studio

LYRouter Studio 是 [LYRouter](https://lyrouter.com) 为 DeepSeek Harness 推出的官方多模态创作插件。**在聊天框和画布中，都可以直接生图、改图、生视频。**

在对话里告诉 DeepSeek 你想做什么，或打开无限画布，自己选模型、连素材、调参数。两种方式都能独立使用，也可以从一张聊天中生成的图片开始，在画布上改出几个版本，再把最喜欢的一张做成视频。

[官方网站](https://lyrouter.com) · [控制台与 API 文档](https://platform.lyrouter.com) · [npm 安装包](https://www.npmjs.com/package/dsh-plugin-lyrouter-media) · [安装与配置](#安装与配置) · [更新记录](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CHANGELOG.md)

---

## 核心特性

### 1. 在聊天框中创作

无需打开画布，直接告诉 DeepSeek 你想生成什么。可以指定模型、画幅、分辨率和时长，也可以让它先列出当前账号可用的模型。

> 用工作区里的咖啡包装图，做一张 9:16 的新品海报。保留包装上的文字，背景换成清晨的咖啡馆，画面上方留白。

拿到海报后，接着在同一个对话里说就可以了。

> 用刚才的海报做首帧，生成一段 5 秒的视频。镜头慢慢推近，杯口升起热气，阳光在桌面上移动。

图片和视频会保存到本地。你也可以随时在对话中查询视频进度、下载成片。

### 2. 在无限画布上创作

- **生图与生视频**　在画布底部切换「生图」和「生视频」，输入提示词，选择模型和参数即可生成。两种模式分别保留草稿，切换模型时会记住各自的参数。
- **添加参考素材**　可拖入图片、视频和音频，也可直接粘贴图片。点创作台的 `+`、输入 `@` 或从素材卡拖线，指定源图、蒙版、首帧、尾帧等用途。单击素材卡只选中素材。
- **AI 润色与看图写词**　写下构思，让 AI 补充构图、光影和运镜细节。也可以连入图片或视频，留空提示词，点「看图写词」生成描述。润色后可一键还原。
- **多版本对比**　点「以此图改图」用当前图片开始编辑，点「生成新版本」沿用原参考素材再做一版。双击图片查看原图，点「整理排版」按生成关系排列作品。

### 3. 在聊天和画布之间接着创作

聊天中生成的作品和任务进度会同步到画布。比如上面的咖啡海报，你可以在画布里试几种背景和配色，选好后点「生视频」，用这张图作为首帧。

想交给 DeepSeek 继续处理时，点卡片上的 `@` 复制素材路径，粘贴到聊天框并说明需求。也可以请 DeepSeek 查看画布、创建草稿、连接素材或整理布局。[查看 7 个 Agent 工具](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/tools.md)

### 4. 用参考音频创作视频

在「生视频」中选择支持参考音频的模型，点 `+` 添加 MP3 或 WAV。点文件名展开音频详情，可以拖动进度条试听、调整顺序或重复引用。提示词里的音频编号会随顺序更新。

> 跟着 @音频1 的鼓点切换镜头，从 @图1 的空舞台切到 @图2 的演出现场，最后一个重拍时全场亮灯。

参考音频用于引导创作，成片是否带声音可在支持的模型上单独设置。若首尾帧与其他参考素材不能混用，可点「全部转为参考图」，保留图片顺序和提示词。转换后不再固定首尾画面，确认后再生成。[查看参考音频支持范围](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/tools.md#视频参考音频)

## 支持的模型

| 用途 | 支持的模型系列 | 默认模型 |
| --- | --- | --- |
| 生图与改图 | Doubao Seedream 5.0 Pro / 5.5、Gemini Nano Banana 3 / 2.1、Gemini 3 Pro Image / 3.1 Flash Image、GPT-Image 2 / 2.5 / 2.6、Qwen Image 2.0 / 3.0、MiniMax H3 Image | Seedream 5.5 |
| 视频生成 | Qwen HappyWan、Wan 3.0、Doubao Seedance 2.0 / 2.5 / 2.6 / 2.6 Flash、Magi-2、MiniMax H3 / H3 Max | HappyWan 720P |

**0.2.3 新增**　Qwen Image 3.0 支持同时参考 1–3 张图片改图，一次最多生成 6 张。Seedance 2.6 标准版最高支持 4K，Seedance 2.6 Flash 支持 480p、720p 和 1080p。两款都支持 4–30 秒或自动时长。

还可按模型使用多图融合、蒙版局部重绘、Nano Banana 3 最高 8K 超分、视频编辑与延长。可选水印默认关闭，实际可用模型以账号为准。[查看各模型参数与参考素材要求](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/tools.md#模型参数与参考素材)

## 素材与作品保存

- **作品保存在本地**　默认保存到提交任务时所在工作区的 `outputs/lyrouter`。工作区不可用时，保存到系统图片目录下的 `LYRouter` 文件夹。点画布顶部的文件夹图标查看路径，也可设置固定目录。
- **参考素材托管**　新安装默认使用「LYRouter 官方素材库 · 智能自动」。本地参考图优先整组直传。总大小超过 12 MiB、组内已有 HTTPS 链接或模型要求链接时，支持链接的模型会使用托管。若提交时服务明确拒绝内联图片或请求体过大，插件也可能托管后重试一次。
- **自行选择上传方式**　不希望上传到素材库，可选「仅直传」。也支持阿里云 OSS、腾讯云 COS、Cloudflare R2、Amazon S3 及兼容存储、自定义 Webhook。蒙版、视频和音频按各自规则处理。[查看托管规则与免费额度](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md)
- **继续获取视频**　查询或下载中断后，有任务号的视频可在原卡继续查询或下载，无需重新生成。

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

插件按 MIT 许可开源。官方素材库提供账号共享的免费额度。生图、改图、生视频及 AI 润色可能产生费用，具体价格以控制台为准。请勿将 API Key 粘贴到聊天消息或公开反馈中。

## 插件更新

打开 DeepSeek Harness 的「插件 → 已安装插件」，找到 LYRouter Studio（`dsh-plugin-lyrouter-media`）。有新版本可用时，插件旁会显示更新提示，**直接点击「更新」即可，无需卸载重装。**

画布提示有新版本时，点击「去插件页更新」即可跳转到 DeepSeek Harness 的插件页，再点击「更新」。也可以随时点画布顶部的「检查更新」。更新完成后，可在插件详情中查看「当前版本」。本地压缩包或目录安装的用户请参阅[安装与更新说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md)。

## 文档与支持

- [安装与常见问题](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/installation.md) · [参考素材托管](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/docs/image-host.md) · [数据处理说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/PRIVACY.md)
- [问题反馈](https://github.com/lyrouter/dsh-plugin-lyrouter-media/issues) · [安全问题报告](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/SECURITY.md) · [service@lyrouter.com](mailto:service@lyrouter.com)
- [参与开发](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/CONTRIBUTING.md) · [MIT 许可](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/LICENSE) · [品牌说明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/TRADEMARK.md) · [第三方声明](https://github.com/lyrouter/dsh-plugin-lyrouter-media/blob/main/THIRD_PARTY_NOTICES.md)
