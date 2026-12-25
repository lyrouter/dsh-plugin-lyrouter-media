import { SEEDANCE_FRAME_IMAGE_CONFLICT } from './param-profiles.js'

// Presentation only. The original error and recovery flags stay on the task.
export interface StudioProblem {
  message: string
  details?: string
}

interface Options {
  status?: number
  errorCode?: string
  host?: boolean
  generation?: boolean
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''

const fields: Record<string, string> = {
  size: '分辨率', resolution: '分辨率', area: '分辨率', ratio: '画幅比例', aspect_ratio: '画幅比例',
  seconds: '视频时长', duration: '视频时长', prompt: '提示词', n: '生成张数', quality: '画质',
  first_frame: '首帧', last_frame: '尾帧', mask: '蒙版', image: '参考图', images: '参考图',
  reference_image: '参考图', input_reference: '参考视频', reference_audio: '参考音频',
}

// Never include the response body, request URL, file path or credential in the disclosure.
function safeCode(value: string): string {
  if (!/^[a-z\d][a-z\d_.-]{0,63}$/i.test(value) ||
      /^(?:sk-|akid|akia|bearer|token|secret|api[_-]?key|generic$|internal_error$|reference_contract_error$)/i.test(value)) return ''
  return value
}

function parse(input: unknown, status?: number) {
  const data = record(input)
  const nested = record(data.error)
  const raw = (text(data.error) || text(nested.message) || text(data.message) || text(input)).slice(0, 2500)
  // A local 500 may wrap an upstream 401/429. Older cards only store the formatted string.
  const wrapped = raw.match(/\bHTTP\s*([45]\d{2})\b/i) ?? raw.match(/^([45]\d{2})(?:\s|$)/)
  const tag = raw.match(/(?:^|[:：]\s*)\[([\w.-]{1,64})\]/)?.[1]
  const bare = /^[\w.-]+$/.test(raw) && /[_\d]|[a-z][A-Z]|^[A-Z]{3,}$/.test(raw) ? raw : ''
  const code = safeCode(tag || text(nested.code) || text(raw.match(/"code"\s*:\s*"?([\w.-]+)/)?.[1])) ||
    safeCode(text(data.code) || text(data.errorCode)) || safeCode(bare)
  const statusCode = wrapped?.[1] ?? (/^[45]\d{2}$/.test(code) ? code : status)
  const http = statusCode && /^[45]\d{2}$/.test(String(statusCode)) ? Number(statusCode) : undefined
  const param = text(nested.param ?? data.param) || raw.match(/\(field: ([\w.\[\]-]+)\)/)?.[1] || ''
  const field = param.split(/[.[]/, 1)[0]
  const label = Object.hasOwn(fields, field) ? fields[field] : ''
  const details = [http ? 'HTTP ' + http : '', code !== String(http) && code, label && field].filter(Boolean).join(' · ')
  return { raw, http, code, label, details: details || undefined }
}

// Local validation often already has a more specific instruction than an HTTP status.
// Do not pass through provider diagnostics or interpolated sensitive values as prose.
function localHint(raw: string): boolean {
  if (!/[\u4e00-\u9fff]/.test(raw) || raw.length > 300) return false
  const diagnostic = /错误码|错误代码|\bHTTP\s*\d|\b(?:POST|GET|PUT|PATCH|DELETE)\s+\/|\bstatus\s*=|\b(?:Error|Exception):|\[[\w.-]+\]|[{}<>]|\n|(?:^|[^\w])[A-Z]{2,}_[A-Z_]{2,}\b/
  const privateValue = /:\/\/|data:|\/(?:Users|home|private|tmp|var|etc|mnt|opt|Volumes|root)\/|[A-Z]:\\|\bsk-|bearer\s|(?:token|key|secret|signature|authorization)\s*[:=]|\b[A-Za-z0-9_-]{40,}/i
  return !diagnostic.test(raw) && !privateValue.test(raw)
}

export function describeStudioError(input: unknown, options: Options = {}): StudioProblem {
  const { raw, http, code, label, details } = parse(input, options.status)
  const problem = (message: string): StudioProblem => ({ message, details })
  const hint = (message: string): StudioProblem => ({ message })
  // These statuses determine the available action. A download 403 is not an API-key failure.
  switch (options.errorCode) {
    case 'VIDEO_POLL_FAILED': return problem('云端任务可能仍在进行。请继续查询原任务，避免重复计费。')
    case 'VIDEO_DOWNLOAD_FAILED': return problem('请检查网络和保存目录，然后重新下载原视频。')
    case 'IMAGE_HOST_REQUIRED': return problem('请使用官方素材库、自有存储，或提供可访问的 HTTPS 素材链接。')
    case 'IMAGE_HOST_CONSENT_REQUIRED': return hint('旧版素材授权已失效，请重新选择托管方式。')
  }
  if (/下载第 \d+ 张生成图片|生成图片下载内容无效/.test(raw)) {
    return problem('图片已返回，但未能保存。请先检查网络和保存目录，重新生成可能再次计费。')
  }
  if (/未找到绑定到.*LYRouter API Key/.test(raw)) return hint('请点击画布顶部的钥匙图标，配置 LYRouter API Key。')
  if (/(?:first|last)[ _]frame(?: image)? content cannot be mixed with reference image/i.test(raw)) {
    return problem(SEEDANCE_FRAME_IMAGE_CONFLICT)
  }
  if (code === 'INCOMPLETE_ENHANCEMENT') {
    return hint(localHint(raw) && raw.includes('已保留原文') ? raw : '润色结果不完整，已保留原文。请精简提示词或切换润色模型。')
  }
  if (localHint(raw) && (!code || options.host)) return hint(raw)

  const reason = (code + ' ' + raw).toLowerCase().replace(/[\s_.-]+/g, '')
  const hosting = options.host || /素材库|对象存储|\b(?:OSS|COS|S3|R2|Webhook)\b/i.test(raw)
  if (hosting && /quotaexceeded|额度不足/.test(reason)) return problem('素材托管额度不足，请等待额度恢复或更换存储。')
  if (hosting && (http === 401 || http === 403 || /accessdenied|signaturedoesnotmatch/.test(reason))) {
    return problem('素材服务拒绝了访问，请检查托管凭证和读写权限。')
  }
  if (/inputimagesensitivecontentdetected/.test(reason)) {
    return problem('参考图未通过审核，请检查并更换图片。')
  }
  if (/inputtextsensitivecontentdetected/.test(reason)) {
    return problem('提示词未通过审核，请调整内容后再试。')
  }
  if (/contentpolicy|contentfilter|sensitivecontent|contentsafety|datainspectionfailed|moderationblocked|safetyviolation|responsibleaipolicyviolation|内容审核|敏感内容/.test(reason)) {
    return problem('内容未通过审核，请调整提示词或更换参考素材。')
  }
  if (/insufficientbalance|balanceinsufficient|insufficientfunds|accountoverdue|余额不足/.test(reason)) {
    return problem('账户余额不足，请在 LYRouter 控制台检查余额。')
  }
  if (/insufficientquota|quotaexceeded|billinghardlimit|额度不足/.test(reason) || http === 402) {
    return problem('可用额度不足，请在 LYRouter 控制台检查余额和用量限制。')
  }
  if (/modelnotfound|modelnotopen|modelnotavailable|unsupportedmodel|模型不存在/.test(reason)) {
    return problem('当前模型不可用，请刷新模型列表或换一个模型。')
  }
  if (/invalidapikey|incorrectapikey|authenticationerror|unauthorized|密钥无效/.test(reason) || http === 401) {
    return problem('身份验证失败，请检查 LYRouter API Key 是否有效。')
  }
  if (http === 403 || /permissiondenied|accessdenied|forbidden/.test(reason)) {
    return problem('当前账号没有执行此操作的权限，请检查密钥权限和模型授权。')
  }
  if (http === 429 || /ratelimit|toomanyrequests|concurrencylimit|请求过于频繁/.test(reason)) {
    return problem('请求过于频繁，请等当前任务完成或稍后再试。')
  }
  if (http === 413 || /payloadtoolarge|entitytoolarge|filetoolarge/.test(reason)) {
    return problem('提交的内容过大，请压缩素材或减少参考文件数量。')
  }
  if (/imageurlunsupported/.test(reason)) return problem('模型不支持图片链接，请在参考素材托管中选择直传。')
  if (/mustbe(an?)?https|invalidimageurl|failedtodownload|imagedownloadfailed/.test(reason)) {
    return problem('模型无法读取参考素材，请检查链接是否可访问，或重新添加本地文件。')
  }
  if (/nodenotfound|edgenotfound/.test(reason)) return problem('卡片或连线已不存在，请刷新画布。')
  if (/enoent|filenotfound/.test(reason)) return problem('找不到本地文件，请检查保存目录或重新添加素材。')
  if (/enospc/.test(reason)) return problem('本地磁盘空间不足，请清理空间或更换保存目录。')
  if (http === 415 || /unsupportedformat|invalidimageformat/.test(reason)) {
    return problem('素材格式不受支持，请转换格式后重新添加。')
  }
  if (/官方 8K 提示/.test(raw)) return problem('请先将源图超分至 2K，再用得到的图片超分至 8K。')
  if (http === 400 || http === 422 || /invalidparam|invalidrequest|unknownparameter|unsupportedparameter/.test(reason)) {
    return problem(label ? `请检查${label}设置是否符合当前模型的要求。` : '请检查提示词、参考素材和参数是否符合模型要求。')
  }
  if (/status=(cancelled|canceled)/i.test(raw)) return problem('云端任务已取消。')
  if (/status=expired/i.test(raw) || http === 410) return problem('任务或链接已过期，请检查原任务记录。')
  if (http === 409) return problem('任务状态已变化，请先刷新画布，避免重复提交。')
  if (http === 404) return problem('找不到请求的资源，请刷新后确认模型或任务是否仍可用。')
  if (/status=(failed|error)\b/i.test(raw)) return problem('任务已在云端停止。请先查看任务记录，重新生成可能再次计费。')
  const timeout = http === 408 || http === 504 || /timeout|timedout|超时/.test(reason)
  if (timeout || /failedtofetch|fetchfailed|networkerror|loadfailed|econnreset|econnrefused|enotfound|networkrequestfailed|networkconnectionlost/.test(reason)) {
    const cause = timeout ? '等待服务响应超时。' : '网络连接中断，请检查网络。'
    return problem(cause + (options.generation ? '请先确认任务状态，避免重复计费。' : '请稍后再试。'))
  }
  if ((http && http >= 500) || /overloaded|serverbusy|serviceunavailable/.test(reason)) {
    return problem(options.generation ? '服务暂时不可用，请先检查任务记录，避免重复提交。' : '服务暂时不可用，请稍后再试。')
  }
  return problem(options.generation ? '暂时无法确认失败原因，请先查看任务记录，避免重复计费。' : '操作未完成，请稍后再试。')
}
