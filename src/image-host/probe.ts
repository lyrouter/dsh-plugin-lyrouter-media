import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageHostConfig } from '../config.js'
import { sniffImageExtension } from '../storage.js'
import { redactSensitiveUrls, resolveDraftImageHostConfig } from './config.js'
import { createHostAdapter } from './registry.js'
import {
  HostAdapterError,
  type HostId,
  type HostObject,
  type HostProbeResult,
  type ProbeStageResult,
} from './types.js'

/** 68-byte synthetic 1x1 transparent PNG (never reads user files). */
const SYNTHETIC_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)
const SYNTHETIC_PNG_SHA256 = createHash('sha256').update(SYNTHETIC_1X1_PNG).digest('hex')
const PROBE_READ_TIMEOUT_MS = 15_000
const PROBE_READ_MAX_BYTES = 1024 * 1024

function withTimeout(callerSignal?: AbortSignal, ms = PROBE_READ_TIMEOUT_MS): AbortSignal {
  const t = AbortSignal.timeout(ms)
  return callerSignal ? AbortSignal.any([callerSignal, t]) : t
}

/**
 * 4-stage connectivity probe:
 * 1. Upload synthetic 1x1 PNG (using isolated key prefix)
 * 2. Clean independent GET download (no auth headers, no cookies, no LYRouter headers, no HEAD substitute)
 * 3. Verify HTTP 200, non-HTML image MIME, PNG header magic bytes, and exact SHA-256 (for object storage)
 * 4. Attempt cleanup of ONLY this probe object in `finally`
 * NEVER returns full signed URLs to the frontend.
 */
export async function runHostConnectivityProbe(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  draftPatch: Record<string, unknown>
  draftSecretToken?: string
  confirmTempTest?: boolean
  signal?: AbortSignal
}): Promise<HostProbeResult> {
  const startedAt = Date.now()
  const { ctx, baseConfig, draftPatch, draftSecretToken, confirmTempTest, signal } = options

  const resolved = await resolveDraftImageHostConfig({
    ctx,
    baseConfig,
    patch: draftPatch,
    secretToken: draftSecretToken,
  })
  const cfg = resolved.config

  if (cfg.provider === 'none') {
    throw new Error('请先选择具体的托管服务后再执行连通性测试。')
  }
  if (cfg.provider === 'free-temp' && confirmTempTest !== true) {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'config',
      errorCode: 'TMPFILES_TEST_CONSENT_REQUIRED',
      message:
        '向第三方 tmpfiles.org 上传测试图片前需要单独确认风险提示。本次测试不会发送你的素材，也不会授权后续上传。',
    })
  }

  const provider = cfg.provider as HostId
  const adapter = createHostAdapter(cfg, resolved.secret)

  let uploadStage: ProbeStageResult = { ok: false, message: '未执行上传' }
  let readStage: ProbeStageResult = { ok: false, skipped: true, message: '因前置阶段失败未执行读取' }
  let verifyStage: ProbeStageResult = { ok: false, skipped: true, message: '因前置阶段失败未执行校验' }
  let cleanupStage: ProbeStageResult = adapter.capabilities.canDelete
    ? { ok: true, skipped: true, message: '无待清理对象' }
    : {
        ok: true,
        skipped: true,
        message: provider === 'free-temp' ? '未验证清理，由第三方管理' : '该服务不支持自动删除测试对象',
      }

  let uploadedObj: HostObject | undefined
  let primaryErrorCode: string | undefined
  let primaryErrorMessage: string | undefined

  try {
    // Stage 1: Upload synthetic PNG
    uploadedObj = await adapter.upload(
      {
        bytes: SYNTHETIC_1X1_PNG,
        mime: 'image/png',
        kind: 'image',
        keyPrefix: 'lyrouter-ref/probe',
      },
      signal,
    )
    uploadStage = { ok: true, message: '测试图片上传成功' }

    // Generate read URL (signed-get or public) in host memory only
    const ttl = Math.min(300, cfg.signedUrlTtlSeconds ?? 300)
    const readInfo = await adapter.getReadUrl(uploadedObj, ttl, signal)

    let readUrl: URL
    try {
      readUrl = new URL(readInfo.url)
    } catch {
      throw new HostAdapterError({
        provider,
        stage: 'read',
        errorCode: 'INVALID_READ_URL',
        message: '生成的下载链接格式无效。',
      })
    }

    if (provider !== 'webhook' && readUrl.protocol !== 'https:') {
      throw new HostAdapterError({
        provider,
        stage: 'read',
        errorCode: 'HTTPS_REQUIRED',
        message: '最终下载地址必须为 https:// 加密链接。',
      })
    }
    if (
      readInfo.allowedReadHosts &&
      readInfo.allowedReadHosts.length > 0 &&
      !readInfo.allowedReadHosts.includes(readUrl.hostname.toLowerCase())
    ) {
      throw new HostAdapterError({
        provider,
        stage: 'read',
        errorCode: 'READ_HOST_NOT_ALLOWED',
        message: `最终下载域名（${readUrl.hostname}）不在允许范围内，已拒绝读取。`,
      })
    }

    // Stage 2: Clean independent GET (no Authorization, no Cookie, no LYRouter headers, no redirects)
    const getRes = await fetch(readUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: withTimeout(signal),
    })

    if (getRes.status >= 300 && getRes.status < 400) {
      readStage = {
        ok: false,
        httpStatus: getRes.status,
        errorCode: 'READ_REDIRECT_REJECTED',
        message: `独立读取返回重定向 (HTTP ${getRes.status})，已停止测试。`,
      }
      throw new HostAdapterError({
        provider,
        stage: 'read',
        errorCode: 'READ_REDIRECT_REJECTED',
        httpStatus: getRes.status,
        message: readStage.message,
      })
    }

    if (!getRes.ok) {
      const hint =
        getRes.status === 403
          ? '文件已写入，但独立读取返回 403。请检查读取权限、签名有效期、域名和防盗链设置（无需开放整个桶）。'
          : `文件已写入，但独立无凭证读取失败 (HTTP ${getRes.status})。`
      readStage = {
        ok: false,
        httpStatus: getRes.status,
        errorCode: `READ_HTTP_${getRes.status}`,
        message: hint,
      }
      throw new HostAdapterError({
        provider,
        stage: 'read',
        errorCode: `READ_HTTP_${getRes.status}`,
        httpStatus: getRes.status,
        message: hint,
      })
    }

    const ct = (getRes.headers.get('content-type') || '').toLowerCase()
    const arrayBuf = await getRes.arrayBuffer()
    if (arrayBuf.byteLength > PROBE_READ_MAX_BYTES) {
      throw new HostAdapterError({
        provider,
        stage: 'verify',
        errorCode: 'READ_TOO_LARGE',
        message: '读取到的响应体积异常偏大，与测试图片不符。',
      })
    }
    const readBytes = Buffer.from(arrayBuf)
    readStage = {
      ok: true,
      httpStatus: getRes.status,
      message: `独立无凭证 GET 读取成功 (${readBytes.byteLength} B)`,
    }

    // Stage 3: Verify content type, PNG magic header, and SHA-256 (for cloud object storage)
    if (ct.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html/i.test(readBytes.toString('utf8', 0, 64))) {
      verifyStage = {
        ok: false,
        errorCode: 'VERIFY_HTML_BODY',
        message: '链接返回了 HTML 网页而非图片内容，已停止提交模型。',
      }
      throw new HostAdapterError({
        provider,
        stage: 'verify',
        errorCode: 'VERIFY_HTML_BODY',
        message: verifyStage.message,
      })
    }

    const sniffedExt = sniffImageExtension(readBytes)
    if (sniffedExt !== 'png') {
      verifyStage = {
        ok: false,
        errorCode: 'VERIFY_INVALID_IMAGE',
        message: `读取内容不是可解码的 PNG 图片（检测到 ${sniffedExt || '非图片'}，Content-Type: ${ct || '未知'}）。`,
      }
      throw new HostAdapterError({
        provider,
        stage: 'verify',
        errorCode: 'VERIFY_INVALID_IMAGE',
        message: verifyStage.message,
      })
    }

    const isObjectStorage =
      provider === 'oss' || provider === 'cos' || provider === 's3' || provider === 'r2'
    if (isObjectStorage) {
      const readHash = createHash('sha256').update(readBytes).digest('hex')
      if (readHash !== SYNTHETIC_PNG_SHA256) {
        verifyStage = {
          ok: false,
          errorCode: 'VERIFY_HASH_MISMATCH',
          message: '对象存储读回的字节与原始上传文件 SHA-256 不一致，请检查域名/代理重写设置。',
        }
        throw new HostAdapterError({
          provider,
          stage: 'verify',
          errorCode: 'VERIFY_HASH_MISMATCH',
          message: verifyStage.message,
        })
      }
    }

    verifyStage = {
      ok: true,
      message: isObjectStorage ? 'PNG 文件头与 SHA-256 逐字节校验一致' : 'PNG 文件头与 MIME 校验通过',
    }
  } catch (err) {
    const cleanMsg = redactSensitiveUrls(err instanceof Error ? err.message : String(err))
    if (err instanceof HostAdapterError) {
      primaryErrorCode = err.errorCode
      primaryErrorMessage = cleanMsg
      if (err.stage === 'upload' || err.stage === 'config') {
        uploadStage = {
          ok: false,
          httpStatus: err.httpStatus,
          errorCode: err.errorCode,
          message: cleanMsg,
        }
      } else if (err.stage === 'read' && !readStage.errorCode) {
        readStage = {
          ok: false,
          httpStatus: err.httpStatus,
          errorCode: err.errorCode,
          message: cleanMsg,
        }
      } else if (err.stage === 'verify' && !verifyStage.errorCode) {
        verifyStage = {
          ok: false,
          httpStatus: err.httpStatus,
          errorCode: err.errorCode,
          message: cleanMsg,
        }
      }
    } else {
      primaryErrorCode = 'PROBE_FAILED'
      primaryErrorMessage = cleanMsg
      if (!uploadStage.ok) {
        uploadStage = { ok: false, errorCode: 'PROBE_FAILED', message: cleanMsg }
      }
    }
  } finally {
    // Stage 4: Cleanup ONLY this probe object (never masks upload/read/verify errors!)
    if (uploadedObj && adapter.capabilities.canDelete && adapter.remove) {
      try {
        await adapter.remove(uploadedObj, signal)
        cleanupStage = { ok: true, message: '本轮测试对象已清理' }
      } catch (cleanupErr) {
        const cleanErrMsg = redactSensitiveUrls(
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        )
        cleanupStage = {
          ok: false,
          errorCode:
            cleanupErr instanceof HostAdapterError ? cleanupErr.errorCode : 'CLEANUP_FAILED',
          message: `测试对象清理失败（不影响读写验证结果，可按前缀配置生命周期规则自动过期）：${cleanErrMsg}`,
        }
      }
    }
  }

  const allCoreOk = uploadStage.ok && readStage.ok && verifyStage.ok
  return {
    provider,
    ok: allCoreOk,
    upload: uploadStage,
    read: readStage,
    verify: verifyStage,
    cleanup: cleanupStage,
    elapsedMs: Date.now() - startedAt,
    errorCode: primaryErrorCode,
    errorMessage: primaryErrorMessage,
    summary: allCoreOk
      ? '本机上传和独立读取验证通过（模型所在网络尚未验证，请在画布发起一次任务确认渠道可读）。'
      : primaryErrorMessage || '连通性测试未通过，请查看各阶段报错信息。',
  }
}
