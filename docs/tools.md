# Agent 工具

| 工具名称 | 功能说明 |
| :--- | :--- |
| `lyrouter_generate_image` | 文生图，支持比例、规格、画质与模型专属 `extraParams` |
| `lyrouter_edit_image` | 参考图编辑、多图融合、蒙版局部重绘与 `Nano Banana 3` 直接超分（`UPSCALE`） |
| `lyrouter_generate_video` | 文生视频、首尾帧图生视频、参考视频、参考音频与原生同步声音开关（`generateAudio`） |
| `lyrouter_query_video_task` | 查询异步视频任务进度并下载成片，按实际格式保存为 MP4、MOV 或 WebM |
| `lyrouter_list_media_models` | 动态列出当前账号下全部可用生图、改图、生视频模型与参数配置 |
| `lyrouter_configure_image_host` | 查看或安全保存参考素材托管配置（OSS / COS / S3 / R2 / Webhook / LYRouter 官方素材库，官方素材库复用 LYRouter 凭证，自有存储密钥存入本机凭证库） |
| `lyrouter_canvas_action` | 查看或操作 LYRouter Studio 画布（列出卡片、新建草稿、连线、断线、整理排版、删除卡片） |

在创作台输入 `@` 可选取画布素材并自动连线。要把素材交给 DeepSeek，请点卡片上的 `@`（引用给 Agent）复制路径，再粘贴到聊天框。仅选中上传或截帧卡片不会将它加入当前请求。

聊天中的编辑与视频工具按同一请求参考图整组选择 Base64 或 HTTPS，遵循 12 MiB 自动阈值和模型字段约束。支持可选水印的模型默认关闭，显式设置会保留。

## 画幅与生成新版本

聊天工具的生成张数 `n`、视频时长 `seconds` 和声音开关 `generateAudio` 各填一次即可。若在 `extraParams` 中同时填写 `n`、`seconds` 或 `generate_audio`，请确保与对应选项一致。冲突会在提交前提示修改，视频编辑模式仍沿用源视频时长。

视频首尾帧、参考图和参考视频使用相对路径时，提交后按原工作区定位。独立草稿或旧卡无法确认原位置时，请重新选择素材或移除待补项。

画幅选择器的「所选规格」显示面板预览，展开「查看画幅参数」可核对字段。扩展 JSON 中的画幅字段在提交时还会校验。点完成卡上的「生成新版本」沿用原参考素材并保留原作品。要用成品本身作源图，请点「以此图改图」新建改图草稿。

聊天与画布按实际提交的参数记录规格。卡片上的请求画幅可用于重做，文件宽高则以读取到的成品为准。打开旧画布时按保存的有效像素还原预设或自定义宽高，保留自动档，不批量改写历史卡片。例如 GPT Image 旧卡同时写有 `1024x1536` 和 `9:16` 时，重做沿用 `1024x1536`（2:3）。新请求中相互矛盾的像素和固定比例会在本地提示。既有 `1536x640` 电影档继续按 21:9 显示。

高级 JSON 中，图片推荐用 `aspect_ratio`，视频推荐用 `ratio`。当前在架型号也接受另一种写法和尺寸别名 `resolution`。同一规格请只填一处。提交后，重做沿用已解析的规格，可以直接用选择器修改。生成中改回原画幅或切回相同设置时，按钮会恢复锁定，避免重复提交。

视频时长（`seconds`）、声音（`generate_audio`）和图片张数（`n`）建议直接用创作台设置。若扩展 JSON 与面板选择冲突，请删掉重复字段或将两处改成相同值后再生成。

画布不保存内联媒体内容。重做时如有素材缺失，请按提示补回底图、蒙版、首尾帧或相应位置的参考素材。对不再需要的附图、参考图或参考视频，可以明确移除。旧卡片中未曾记录的素材需自行核对。切换工作区后，请确认原蒙版仍可读取。独立草稿会过滤常见凭证字段和内联媒体。

如果改图已经成功但结果下载失败，插件不会因此自动再次提交生成。手动重新生成可能产生新的费用。

- MiniMax H3 Image 和 Highspeed 可单传像素 `size`，也可组合使用 `area` 和 `aspect_ratio`。聊天传入的 1K、2K、4K 档位会转为 `area`。关闭提示词增强时需指定固定比例或像素。
- Nano Banana 3 超分仅选择清晰度，按原图比例生成。蒙版编辑沿用底图尺寸。Seedream 拆层使用单张底图，仅提交自动或清晰度档位。
- MiniMax H3 与 H3 Max 文生视频可选六种固定比例。首帧驱动时跟随素材。Seedance 首帧和首尾帧也跟随素材，普通参考仍可选比例。Seedance 2.0 Fast、2.0 Mini、2.5 Flash 仅开放 480p 和 720p，旧卡的 1080p 需重新选择。
- HappyWan 和 Prime 用 `reference_task_type` 选择 `auto`、`reference`、`edit` 或 `extend`。两款的编辑和延长均使用自适应比例，编辑沿用源时长。支持这两种任务的 Seedance 也跟随源视频比例。Wan 3.0 与 HappyWan 系列可从已有预设宽高反查比例和档位。Magi-2 只支持自动任务。

## 模型参数与参考素材

模型按完整 ID 匹配，实际可选型号以当前账号的模型目录为准。

### 视频素材组合

画布上的视频来源统一显示为「参考视频」。旧连线 `video_reference` 和 `input_reference` 都可继续使用。编辑或延长由所选模型支持的视频任务决定。

- 指定首帧或尾帧时，请勿混入普通参考图、视频或音频。HappyWan、HappyWan Prime 和 MiniMax H3 允许只传尾帧。H3 Max 在当前插件中仅支持文字或单首帧。
- 多素材分别使用 `referenceImagePaths`、`inputReferencePaths`、`referenceAudioPaths`。同一组素材只传一次，按列表顺序引用。画布可用「全部转为参考图」取消首尾帧约束，随后手动生成。
- 各型号的图片、视频和音频数量上限依次为 Seedance 2.0 系列 9/3/3，2.5 和 2.6 标准版 30/10/10，两个 Flash 版 10/5/5，HappyWan 系列 50/10/10，Wan 3.0 系列与 Magi-2 10/5/5，H3 标准版 9/3/3 且合计最多 12 份。Seedance 2.0 的参考音频须配图或视频。HappyWan 延长任务仅允许视频输入。
- 数量和角色在提交前校验。渠道可用性、编码及最终效果由服务端决定。

### 视频参考音频

`lyrouter_generate_video` 接受单段 `referenceAudioPath` 和有序列表 `referenceAudioPaths`，支持本地文件或 HTTPS 链接。例如，给 HappyWan 传入 `referenceAudioPaths: ["节奏.wav", "过场.mp3", "节奏.wav"]` 时，第一段与第三段分别占用一个名额，时长也计算两次。同一组音频只需填写一次。路径与扩展 JSON 冲突时，请移除重复设置。

| 型号 | 最多段数 | 每段时长 | 累计上限 |
| --- | ---: | --- | ---: |
| Seedance 2.0、Fast、Mini | 3 | 2–15 秒 | 15 秒 |
| Seedance 2.5、2.6 标准版 | 10 | 2–30 秒 | 30 秒 |
| Seedance 2.5 Flash、2.6 Flash | 5 | 2–30 秒 | 30 秒 |
| HappyWan、HappyWan Prime | 10 | 2–45 秒 | 45 秒 |
| Wan 3.0、Wan 3.0 Prime | 5 | 1–15 秒 | 15 秒 |
| Magi-2 | 5 | 2–30 秒 | 30 秒 |
| MiniMax H3 | 3 | 2–15 秒 | 15 秒 |

本地文件限 MP3、WAV，单段最多 15,000,000 字节。远程链接不自动下载测时长。MiniMax H3 Max 暂不接受参考音频。支持 `generateAudio` 的型号可单独选择成片声音，关闭后仍保留参考音频。参考音频用于引导创作，模型不保证逐秒对齐或原声复现。

画布中音频仅连接视频创作卡，角色固定为 `reference_audio`。音频单独编号，图片和视频沿用原有顺序。要重排或重复引用，点击音频名称。指定首尾帧时，若界面出现「全部转为参考图」，可点击取消帧约束再确认生成。AI 润色保留音频标记，不读取音频内容。

### Seedance 2.6 标准版与 Flash

两款均通过 `/v1/videos` 提交，默认 720p，常规时长为 4–30 整秒或自动（`-1`）。画布在「模型个性化参数」中选择视频任务，聊天工具使用 `extraParams.omni_reference_task_type`。

| 模型 ID | 清晰度 | 参考图上限 | 参考视频上限 | 参考音频上限 |
| --- | --- | --- | --- | --- |
| `bytedance/doubao-seedance-2.6` | 720p、1080p、4K | 30 张 | 10 段 | 10 段 |
| `bytedance/doubao-seedance-2.6-flash` | 480p、720p、1080p | 10 张 | 5 段 | 5 段 |

| 任务 | 素材和尺寸 |
| --- | --- |
| 文生视频、通用参考（`reference`） | 档位用 `size`，比例用 `ratio`，支持自适应、16:9、9:16、1:1、4:3、3:4 和 21:9 |
| 首帧、首尾帧 | 使用 `firstFramePath` 和可选的 `lastFramePath`，跟随素材比例。请将任务留空或设为 `auto`，不能混入其他参考素材 |
| 编辑（`edit`） | 需要参考视频，跟随源比例和时长，省略 `seconds` |
| 延长（`extend`） | 需要参考视频，跟随源比例，保留所选时长 |

聊天可按顺序传入 `referenceImagePaths`、`inputReferencePaths` 和 `referenceAudioPaths`，数量上限见上表。单段仍可用原有单数参数。画布支持连接音频卡，也可在参数中每行填写一个音频路径或 HTTPS 链接。视频和音频需要可访问的 HTTPS 地址，本地文件按素材托管设置处理。`generateAudio` 单独控制成片声音。

同一组素材只需设置一次。自定义 JSON 可使用 `reference_image`、`input_reference` 和 `reference_audio`。如与已选任务或素材冲突，请移除重复设置后再提交。

可选 MP4 或 MOV 输出（`output_format`），随机种子 `seed` 的范围为 -1 至 4294967295。聊天生成的卡片会保留实际提交的参数，在画布重新生成时可继续使用。选择 MOV 时，设备能否直接预览取决于本机播放器和视频编码。

### Qwen Image 3.0

`qwen/qwen-image-3.0` 文生图使用 `/v1/images/generations`，改图使用 `/v1/images/edits`。自动画幅省略 `size`。只选 1K 或 2K 时默认 1:1，分别提交 `1024x1024` 或 `2048x2048`。只选固定比例时默认 1K。聊天也可指定像素宽高，总像素需在 512²–2048² 之间，长边不超过短边的 8 倍。

单次生成 1–6 张（`n`）。改图用 `imagePath` 和 `extraImagePaths`，共 1–3 张，不支持蒙版。画布连接源图和附加参考图。插件按顺序通过 `image` 提交整组内联图片或整组 HTTPS 地址。

个性化参数包括 `enable_thinking`、`prompt_extend` 和 `prompt_extend_mode`。直接扩展（`direct`）适用于生图和改图，`agent` 仅适用于纯文生图。同步结果可选择 `response_format` 为 `url` 或 `b64_json`。
