# Agent 工具

| 工具名称 | 功能说明 |
| :--- | :--- |
| `lyrouter_generate_image` | 文生图，支持比例、规格、画质与模型专属 `extraParams` |
| `lyrouter_edit_image` | 参考图编辑、多图融合、局部重绘遮罩与 `Nano Banana 3` 直接超分（`UPSCALE`） |
| `lyrouter_generate_video` | 文生视频、首尾帧图生视频、视频参考衍生与原生同步声音开关（`generateAudio`） |
| `lyrouter_query_video_task` | 查询异步视频任务进度并下载成片 MP4 |
| `lyrouter_list_media_models` | 动态列出当前账号下全部可用生图、改图、生视频模型与参数配置 |
| `lyrouter_configure_image_host` | 查看或安全保存参考素材托管配置（OSS / COS / S3 / R2 / Webhook / LYRouter 官方素材库，官方素材库复用 LYRouter 凭证，自有存储密钥存入本机凭证库） |
| `lyrouter_canvas_action` | 直接查看或操控右侧 LYRouter Studio 画布（列出节点、新建草稿、连线、断线、智能排版、删除卡片） |

聊天中的编辑与视频工具按同一请求参考图整组选择 Base64 或 HTTPS，遵循 12 MiB 自动阈值和模型字段约束。支持可选水印的模型默认关闭，显式设置会保留。
