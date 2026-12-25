export const PRESET_LABELS = {
  auto: '自动识别意图',
  realistic: '写实摄影 / 电影质感',
  ad_poster: '商业广告海报',
  minimal_icon: '极简图标 / 透明贴纸',
  figure_chibi: '手办模型 / Q版盲盒',
  isometric_diorama: '微缩景观 / 等轴剖面',
  knolling: 'Knolling 平铺摆拍',
  naked_3d: '裸眼 3D 折角大屏',
  plush_clay: '毛绒 / 软陶材质重塑',
  surgical_edit: '局部精准改图',
  cinematic_video: '电影运镜 / 有声分镜',
} as const

export type PromptEnhancePreset = keyof typeof PRESET_LABELS

// Allow headroom for models that count reasoning against the completion budget.
// The instruction below still asks for a concise, complete prompt.
export const ENHANCEMENT_MAX_TOKENS = 2048

export class IncompleteEnhancementError extends Error {
  readonly code = 'INCOMPLETE_ENHANCEMENT'
}

interface EnhancementResponse {
  choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null } }>
  stop_reason?: string
  usage?: { completion_tokens?: number }
}

export function readEnhancementContent(response: unknown): string {
  if (!response || typeof response !== 'object') return ''
  const body = response as EnhancementResponse
  const choice = body.choices?.[0]
  const finish = choice?.finish_reason ?? body.stop_reason
  const reason = typeof finish === 'string' ? finish.trim().toLowerCase() : undefined
  // Some compatible endpoints omit the finish reason. A missing full stop is
  // normal for keyword prompts, so never infer truncation from punctuation.
  if (reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens' ||
      (!reason && (body.usage?.completion_tokens ?? 0) >= ENHANCEMENT_MAX_TOKENS)) {
    throw new IncompleteEnhancementError('模型输出达到长度上限，已保留原文。请精简提示词或切换润色模型后重试。')
  }
  if (reason === 'content_filter') {
    throw new IncompleteEnhancementError('润色模型未返回完整内容，已保留原文。请调整提示词后重试。')
  }
  const text = choice?.message?.content
  return typeof text === 'string' ? text : ''
}

export interface PromptEnhanceContext {
  preset?: PromptEnhancePreset
  targetModel?: string
  aspectRatio?: string
  size?: string
  transparentBackground?: boolean
  generateAudio?: boolean
}

export function resolvePromptEnhancePreset(value: unknown): PromptEnhancePreset {
  return typeof value === 'string' && Object.hasOwn(PRESET_LABELS, value)
    ? value as PromptEnhancePreset : 'auto'
}

const RECIPES: Record<Exclude<PromptEnhancePreset, 'auto'>, string> = {
  realistic: '真实摄影、自然材质、合理机位和光线，按体裁选择景深；白底商品图保持纯净背景。',
  ad_poster: '推导品类主色、产品材质与商业打光，简洁醒目主标题和2~3个卖点标签，留足文字排版空间。',
  minimal_icon: '简明轮廓、干净闭合边缘、单一主体、透明或纯色背景，无复杂环境、暗角或杂乱投影。',
  figure_chibi: '1/7比例精雕手办与透明亚克力圆底座，或大头二头身哑光PVC盲盒潮玩。',
  isometric_diorama: '45°等轴测方形立体剖面底座，地表建筑、地下土层与管道细节，或移轴微缩。',
  knolling: '90°垂直俯拍，拆解物件按几何网格严整对齐，间距一致。',
  naked_3d: '繁华街角L型曲面LED巨幕，主体破屏而出，透视与折角连续。',
  plush_clay: '保留原构图、主体神态，重塑为短绒毛毡或手工黏土，细腻触感。',
  surgical_edit: '明确修改目标，严格锁定其余构图、人物五官发型姿态、产品轮廓配色、光影与背景。',
  cinematic_video: '主体动作起止、推拉摇移镜头调度、光影演化、自然物理动态和连贯分镜。',
}

export function buildEnhancementInstruction(
  options: PromptEnhanceContext & { mode: 'image' | 'edit' | 'video' },
  hasReferences: boolean,
): string {
  const preset = resolvePromptEnhancePreset(options.preset)
  return [
    '你是视觉创作与提示词专家。先理解原始意图和参考素材，再选配方，输出可直接生成的提示词。',
    `任务模式：${options.mode}。目标生成模型：${options.targetModel || '未指定'}；画幅：${options.aspectRatio || '未指定'}；尺寸：${options.size || '未指定'}。`,
    '阶段一：严格保留草稿中所有 @图1、@图2、@视频1、@音频1 等序号与指代关系。按原顺序保留音频标记，不猜测音频内容。参考素材按角色标签对应，不得更换序号。',
    hasReferences ? '看懂每张参考图、首尾帧和视频代表帧；局部修改、换装、材质或风格迁移时明确原图人物五官发型、姿态、产品轮廓、镜头机位及非修改区域等不变性锚点。' : '',
    '阶段二：先识别写实摄影、人像、广告海报、图标/贴纸、二次元/国风插画、手办、微缩剖面、平铺、裸眼3D、材质转换、精准改图或视频分镜，再匹配体裁。二次元插画采用清晰线条与分层色彩，国风插画依主题选择水墨、工笔或传统纹样。',
    preset === 'auto'
      ? Object.entries(RECIPES).map(([key, recipe]) => `${PRESET_LABELS[key as keyof typeof RECIPES]}：${recipe}`).join('\n')
      : `用户指定配方「${PRESET_LABELS[preset]}」：${RECIPES[preset]}，忠实服务原始主体。`,
    '图标、贴纸和白底电商图禁止添加复杂环境背景、电影暗角或无关景深。城市/文化主题缺少地标时补齐2~3个代表性建筑或自然元素（如杭州西湖断桥、雷峰塔、三潭印月）。广告缺少配色或文案时补齐品类主色、主标题与卖点。',
    '输出语言与用户输入一致（无文字时中文）；画面内海报标题、招牌、贴纸或气泡文字也必须使用该语言并用引号标出准确文案。按画幅调整竖向纵深或横向宽画幅构图。',
    options.transparentBackground ? '透明背景（transparentBackground=true）：主体独立居中、边缘干净闭合、透明纯净背景，无环境投影杂物。' : '',
    options.mode === 'video' && (options.generateAudio === true || /seedance|veo|kling|wan/i.test(options.targetModel ?? ''))
      ? '补充与画面动作节奏同步的环境音、拟音音效或简短自然对白提示。' : '',
    `generateAudio=${String(options.generateAudio ?? '未指定')}。`,
    options.mode === 'video' ? RECIPES.cinematic_video : '',
    '阶段三：第一行输出 [意图:4到8字方向名]，下一行直接输出紧凑、完整的最终提示词正文（约60~150字）。保留用户指定的文案和约束，完整收尾。不输出解释、标题、外层引号或Markdown。',
  ].filter(Boolean).join('\n')
}

export function parseEnhancedPromptResponse(raw: string, fallbackLabel?: string): {
  enhancedPrompt: string; intentLabel?: string
} {
  let prompt = raw.trim()
  let intentLabel = fallbackLabel
  // Models sometimes place the label inside a code block or quotation.
  const unwrap = (value: string) => value
    .replace(/^\s*```(?:[a-zA-Z0-9_-]+[ \t]*\n|[ \t]*\n)?/u, '').replace(/\s*```\s*$/u, '')
    .replace(/^\s*(?:润色后提示词|优化后提示词|最终提示词|提示词)\s*[:：]\s*/u, '')
    .replace(/^(["'“‘])([\s\S]*)(["'”’])$/u, '$2').trim()
  for (let pass = 0; pass < 4; pass++) {
    prompt = unwrap(prompt)
    const label = /^\s*\[(?:意图|风格|方向)\s*[:：]\s*([^\]\n]{2,16})\]\s*/u.exec(prompt)
    if (label) {
      intentLabel = label[1].trim()
      prompt = prompt.slice(label[0].length)
    }
  }
  return { enhancedPrompt: prompt.trim(), intentLabel }
}
