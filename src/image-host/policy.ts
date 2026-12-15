import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageHostConfig } from '../config.js'
import {
  checkHostConfigCompleteness,
  loadEffectiveImageHostState,
  redactSensitiveUrls,
  resolveImageHostSecret,
} from './config.js'
import { createHostAdapter, getHostDisplayName } from './registry.js'
import type {
  ConsentPlanFileSummary,
  HostConsentPlanSummary,
  HostId,
  MediaKind,
} from './types.js'

const PLAN_TTL_MS = 10 * 60 * 1000

export interface PlannedUploadFile {
  slotIndex: number
  role: string
  absPath: string
  fileName: string
  mediaKind: MediaKind
  mimeType: string
  byteSize: number
  sha256: string
  /** In-memory bytes snapshot captured when planning. */
  bytes: Uint8Array
}

export interface ApprovedSlotRecord {
  readonly slotIndex: number
  readonly role: string
  readonly absPath: string
  readonly sha256: string
  readonly byteSize: number
  readonly mimeType: string
  readonly mediaKind: MediaKind
}

export interface ApprovedUploadGrant {
  readonly planId: string
  readonly targetProvider: 'free-temp'
  readonly model: string
  readonly purpose: HostConsentPlanSummary['purpose']
  readonly forceUploadAllLocals: boolean
  readonly overrideTargetProvider?: 'free-temp'
  readonly slotSummaryHash: string
  readonly taskKind?: 'image' | 'video'
  readonly taskInputSignature?: string
  readonly expectedInputCount?: number
  readonly extraReferenceAudioUrl?: string
  readonly approvedSlotIndices: ReadonlySet<number>
  readonly approvedItems: readonly ApprovedSlotRecord[]
  readonly verifiedFiles: ReadonlyMap<
    string,
    { bytes: Uint8Array; mimeType: string; mediaKind: MediaKind; sha256: string }
  >
}

interface StoredPendingPlan {
  planId: string
  nodeId: string
  workspaceDir: string
  targetProvider: 'free-temp'
  purpose: HostConsentPlanSummary['purpose']
  willSubmitModelTask: boolean
  model: string
  configVersion: string
  forceUploadAllLocals: boolean
  overrideTargetProvider?: 'free-temp'
  slotSummaryHash: string
  taskKind?: 'image' | 'video'
  taskInputSignature?: string
  expectedInputCount?: number
  extraReferenceAudioUrl?: string
  createdAt: number
  expiresAt: number
  consumed: boolean
  note?: string
  items: PlannedUploadFile[]
}

export class ImageHostRequiredError extends Error {
  readonly code = 'IMAGE_HOST_REQUIRED' as const
  readonly model: string
  readonly localPaths: string[]
  readonly upstreamMessage: string

  constructor(options: { model: string; localPaths: string[]; upstreamMessage: string }) {
    const fileNames = options.localPaths.map(p => basename(p)).join(', ')
    const guidance = [
      `当前模型 (${options.model}) 提交本次参考素材时需要公网可访问的 HTTPS 链接（无法直接提交本地数据或体积超限）。`,
      `涉及文件：${fileNames}`,
      `原因说明：${redactSensitiveUrls(options.upstreamMessage)}`,
      ``,
      `请帮我检查当前模型能否直接提交参考素材，或指导我配置自有存储（阿里云 OSS / 腾讯云 COS / S3 / R2 / 自定义 Webhook）。如确需免费托管，仅可提示我在画布中确认使用第三方 tmpfiles.org。该服务存在数据泄漏风险，请勿上传隐私数据。此消息没有授权自动上传文件、选择其他图床或重试生成。`,
    ].join('\n')
    super(guidance)
    this.name = 'ImageHostRequiredError'
    this.model = options.model
    this.localPaths = options.localPaths
    this.upstreamMessage = options.upstreamMessage
  }
}

export class ImageHostConsentRequiredError extends Error {
  readonly code = 'IMAGE_HOST_CONSENT_REQUIRED' as const
  readonly plan: HostConsentPlanSummary

  constructor(plan: HostConsentPlanSummary) {
    const sizeKb = (plan.totalBytes / 1024).toFixed(1)
    const names = plan.files.map(f => f.fileName).join(', ')
    const msg = [
      `等待你的单次上传确认：本次将向第三方 tmpfiles.org 上传 ${plan.fileCount} 个文件（共 ${sizeKb} KB：${names}），并将下载链接提交给模型 ${plan.model}。`,
      `第三方服务存在数据泄漏风险，请勿上传个人隐私或机密数据。请在 LYRouter Studio 画布中查看完整文件清单并手动确认「仅本次上传」，或改用自有存储。`,
    ].join('\n')
    super(msg)
    this.name = 'ImageHostConsentRequiredError'
    this.plan = plan
  }
}

function toSanitizedSummary(stored: StoredPendingPlan): HostConsentPlanSummary {
  const files: ConsentPlanFileSummary[] = stored.items.map(item => ({
    slotIndex: item.slotIndex,
    role: item.role,
    fileName: item.fileName,
    mediaKind: item.mediaKind,
    mimeType: item.mimeType,
    byteSize: item.byteSize,
    sha256Short: item.sha256.slice(0, 12),
  }))
  const totalBytes = stored.items.reduce((sum, f) => sum + f.byteSize, 0)
  return {
    planId: stored.planId,
    nodeId: stored.nodeId,
    targetProvider: stored.targetProvider,
    targetDisplayName: getHostDisplayName(stored.targetProvider),
    purpose: stored.purpose,
    willSubmitModelTask: stored.willSubmitModelTask,
    model: stored.model,
    fileCount: files.length,
    totalBytes,
    files,
    createdAt: stored.createdAt,
    expiresAt: stored.expiresAt,
    note: stored.note,
  }
}

/**
 * Host-memory single-use consent manager for third-party temporary hosting (`tmpfiles.org`).
 * - Never persists one-time grants to disk, node params, or SSE payloads.
 * - Atomically consumes a plan once and restores exact planned scope/dispositions without expanding to unapproved slots.
 */
export class HostConsentManager {
  private readonly plansByNode = new Map<string, StoredPendingPlan>()

  createPendingPlan(options: {
    nodeId: string
    workspaceDir: string
    model: string
    purpose: HostConsentPlanSummary['purpose']
    willSubmitModelTask: boolean
    configVersion: string
    forceUploadAllLocals: boolean
    overrideTargetProvider?: 'free-temp'
    slotSummaryHash: string
    taskKind?: 'image' | 'video'
    taskInputSignature?: string
    expectedInputCount?: number
    extraReferenceAudioUrl?: string
    items: PlannedUploadFile[]
    note?: string
  }): HostConsentPlanSummary {
    const now = Date.now()
    const stored: StoredPendingPlan = {
      planId: `plan_${now.toString(36)}_${randomBytes(6).toString('hex')}`,
      nodeId: options.nodeId,
      workspaceDir: options.workspaceDir,
      targetProvider: 'free-temp',
      purpose: options.purpose,
      willSubmitModelTask: options.willSubmitModelTask,
      model: options.model,
      configVersion: options.configVersion,
      forceUploadAllLocals: options.forceUploadAllLocals,
      overrideTargetProvider: options.overrideTargetProvider,
      slotSummaryHash: options.slotSummaryHash,
      taskKind: options.taskKind,
      taskInputSignature: options.taskInputSignature,
      expectedInputCount: options.expectedInputCount,
      extraReferenceAudioUrl: options.extraReferenceAudioUrl,
      createdAt: now,
      expiresAt: now + PLAN_TTL_MS,
      consumed: false,
      note: options.note,
      items: options.items,
    }
    this.plansByNode.set(options.nodeId, stored)
    return toSanitizedSummary(stored)
  }

  getPendingPlanSummary(nodeId: string): HostConsentPlanSummary | undefined {
    const plan = this.plansByNode.get(nodeId)
    if (!plan || plan.consumed) return undefined
    if (Date.now() > plan.expiresAt) {
      this.plansByNode.delete(nodeId)
      return undefined
    }
    return toSanitizedSummary(plan)
  }

  /**
   * Cancels a pending plan ONLY if `expectedPlanId` is omitted or matches the active planId,
   * preventing a stale cancel request for an old plan from revoking a newer pending plan.
   */
  cancelPendingPlan(nodeId: string, expectedPlanId?: string): 'cancelled' | 'mismatch' | 'missing' {
    const existing = this.plansByNode.get(nodeId)
    if (!existing || existing.consumed) return 'missing'
    if (Date.now() > existing.expiresAt) {
      this.plansByNode.delete(nodeId)
      return 'missing'
    }
    if (expectedPlanId && existing.planId !== expectedPlanId) {
      return 'mismatch'
    }
    existing.consumed = true
    this.plansByNode.delete(nodeId)
    return 'cancelled'
  }

  invalidateForNode(nodeId: string): boolean {
    const existing = this.plansByNode.get(nodeId)
    if (!existing) return false
    existing.consumed = true
    this.plansByNode.delete(nodeId)
    return true
  }

  invalidateAll(): void {
    for (const plan of this.plansByNode.values()) {
      plan.consumed = true
    }
    this.plansByNode.clear()
  }

  async consumeApprovedPlan(options: {
    nodeId: string
    planId: string
    workspaceDir: string
    currentConfigVersion: string
    verifyCurrentTaskInput?: (planMeta: {
      taskKind?: 'image' | 'video'
      taskInputSignature?: string
      expectedInputCount?: number
      extraReferenceAudioUrl?: string
    }) => Promise<void>
  }): Promise<ApprovedUploadGrant> {
    const plan = this.plansByNode.get(options.nodeId)
    if (!plan || plan.planId !== options.planId) {
      throw new Error('待确认上传计划不存在或已失效，请重新发起任务。')
    }
    if (plan.consumed) {
      throw new Error('本次上传授权已被使用，无法重复提交。')
    }
    // Atomic single-use consumption BEFORE any async disk/network I/O!
    plan.consumed = true
    this.plansByNode.delete(options.nodeId)

    if (Date.now() > plan.expiresAt) {
      throw new Error('本次上传确认已超时失效，请重新发起确认。')
    }
    if (plan.workspaceDir !== options.workspaceDir) {
      throw new Error('当前工作区已变化，旧上传确认已失效，请重新确认。')
    }
    if (plan.configVersion !== options.currentConfigVersion) {
      throw new Error('托管配置已变更，旧上传确认已失效，请重新确认。')
    }

    if (options.verifyCurrentTaskInput) {
      await options.verifyCurrentTaskInput({
        taskKind: plan.taskKind,
        taskInputSignature: plan.taskInputSignature,
        expectedInputCount: plan.expectedInputCount,
        extraReferenceAudioUrl: plan.extraReferenceAudioUrl,
      })
    }

    const verifiedFiles = new Map<
      string,
      { bytes: Uint8Array; mimeType: string; mediaKind: MediaKind; sha256: string }
    >()

    for (const item of plan.items) {
      if (verifiedFiles.has(item.absPath)) continue
      const currentBytes = await readFile(item.absPath)
      const currentSha = createHash('sha256').update(currentBytes).digest('hex')
      if (currentBytes.byteLength !== item.byteSize || currentSha !== item.sha256) {
        throw new Error(
          `文件「${item.fileName}」在确认后内容已发生变化，已中止上传。请重新发起任务并再次确认。`,
        )
      }
      verifiedFiles.set(item.absPath, {
        bytes: currentBytes,
        mimeType: item.mimeType,
        mediaKind: item.mediaKind,
        sha256: currentSha,
      })
    }

    const approvedItems: ApprovedSlotRecord[] = plan.items.map(item => ({
      slotIndex: item.slotIndex,
      role: item.role,
      absPath: item.absPath,
      sha256: item.sha256,
      byteSize: item.byteSize,
      mimeType: item.mimeType,
      mediaKind: item.mediaKind,
    }))

    return {
      planId: plan.planId,
      targetProvider: plan.targetProvider,
      model: plan.model,
      purpose: plan.purpose,
      forceUploadAllLocals: plan.forceUploadAllLocals,
      overrideTargetProvider: plan.overrideTargetProvider,
      slotSummaryHash: plan.slotSummaryHash,
      taskKind: plan.taskKind,
      taskInputSignature: plan.taskInputSignature,
      expectedInputCount: plan.expectedInputCount,
      extraReferenceAudioUrl: plan.extraReferenceAudioUrl,
      approvedSlotIndices: new Set(approvedItems.map(a => a.slotIndex)),
      approvedItems,
      verifiedFiles,
    }
  }
}

export const defaultHostConsentManager = new HostConsentManager()

/**
 * Unified single upload execution gate for ALL code paths (Canvas routes, retries, and Agent tools).
 * - Validates the ENTIRE batch of planned upload slots against `approvedGrant` BEFORE uploading byte 1!
 * - Deduplicates identical local files so each unique file is uploaded at most once.
 * - Never switches providers on failure; reports partial-upload counts accurately.
 */
export async function executePlannedHostUploads(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  workspaceDir: string
  model: string
  purpose: HostConsentPlanSummary['purpose']
  forceUploadAllLocals?: boolean
  slotSummaryHash: string
  taskKind?: 'image' | 'video'
  taskInputSignature?: string
  expectedInputCount?: number
  extraReferenceAudioUrl?: string
  items: PlannedUploadFile[]
  overrideTargetProvider?: 'free-temp'
  nodeId?: string
  consentManager?: HostConsentManager
  approvedGrant?: ApprovedUploadGrant
  signal?: AbortSignal
}): Promise<{
  urlByAbsPath: Map<string, string>
  provider: HostId
}> {
  const {
    ctx,
    baseConfig,
    workspaceDir,
    model,
    purpose,
    forceUploadAllLocals = false,
    slotSummaryHash,
    taskKind,
    taskInputSignature,
    expectedInputCount,
    extraReferenceAudioUrl,
    items,
    overrideTargetProvider,
    nodeId,
    consentManager,
    approvedGrant,
    signal,
  } = options

  if (items.length === 0) {
    return { urlByAbsPath: new Map(), provider: 'free-temp' }
  }

  const loaded = await loadEffectiveImageHostState(baseConfig)
  const cfg = loaded.config
  const secret = await resolveImageHostSecret(ctx, cfg)
  const completeness = checkHostConfigCompleteness(cfg, Boolean(secret))

  let targetProvider: HostId | undefined
  if (overrideTargetProvider === 'free-temp') {
    targetProvider = 'free-temp'
  } else if (cfg.provider === 'free-temp') {
    targetProvider = 'free-temp'
  } else if (completeness.ready && cfg.provider !== 'none') {
    targetProvider = cfg.provider as HostId
  }

  if (!targetProvider) {
    throw new ImageHostRequiredError({
      model,
      localPaths: items.map(i => i.absPath),
      upstreamMessage:
        loaded.migrationNotice ||
        completeness.missingReason ||
        '尚未配置可用的参考素材托管服务。',
    })
  }

  const adapter = createHostAdapter(cfg, secret, targetProvider)
  for (const item of items) {
    if (!adapter.capabilities.media.includes(item.mediaKind)) {
      throw new Error(
        `${getHostDisplayName(targetProvider)} 暂不支持上传 ${
          item.mediaKind === 'video' ? '视频' : item.mediaKind === 'audio' ? '音频' : item.mediaKind
        }（${item.fileName}）。请使用自有存储（阿里云 OSS / 腾讯云 COS / S3 / R2）或提供可用 HTTPS 链接。`,
      )
    }
    if (adapter.capabilities.maxBytes && item.byteSize > adapter.capabilities.maxBytes) {
      throw new Error(
        `文件「${item.fileName}」大小超出 ${getHostDisplayName(targetProvider)} 限制（${Math.round(
          adapter.capabilities.maxBytes / (1024 * 1024),
        )} MB），请改用自有对象存储。`,
      )
    }
  }

  if (targetProvider === 'free-temp') {
    if (!approvedGrant || approvedGrant.targetProvider !== 'free-temp') {
      const manager = consentManager ?? defaultHostConsentManager
      const summary = nodeId
        ? manager.createPendingPlan({
            nodeId,
            workspaceDir,
            model,
            purpose,
            willSubmitModelTask: true,
            configVersion: loaded.configVersion,
            forceUploadAllLocals,
            overrideTargetProvider,
            slotSummaryHash,
            taskKind,
            taskInputSignature,
            expectedInputCount,
            extraReferenceAudioUrl,
            items,
          })
        : {
            planId: `agent_${randomBytes(4).toString('hex')}`,
            nodeId: 'agent',
            targetProvider: 'free-temp' as const,
            targetDisplayName: getHostDisplayName('free-temp'),
            purpose,
            willSubmitModelTask: true,
            model,
            fileCount: items.length,
            totalBytes: items.reduce((s, f) => s + f.byteSize, 0),
            files: items.map(f => ({
              slotIndex: f.slotIndex,
              role: f.role,
              fileName: f.fileName,
              mediaKind: f.mediaKind,
              mimeType: f.mimeType,
              byteSize: f.byteSize,
              sha256Short: f.sha256.slice(0, 12),
            })),
            createdAt: Date.now(),
            expiresAt: Date.now() + PLAN_TTL_MS,
          }
      throw new ImageHostConsentRequiredError(summary)
    }

    // Whole-batch verification BEFORE sending the 1st byte of ANY file!
    if (approvedGrant.model !== model) {
      throw new Error('模型已变更，与已确认的上传计划不一致，已中止上传（0 个文件发出）。')
    }
    if (approvedGrant.slotSummaryHash !== slotSummaryHash) {
      throw new Error('当前节点参考素材组合与已确认的上传计划不一致，已中止上传（0 个文件发出）。')
    }
    if (items.length !== approvedGrant.approvedItems.length) {
      throw new Error('待上传文件数量与已确认计划不一致，已中止上传（0 个文件发出）。')
    }
    for (let i = 0; i < items.length; i++) {
      const cur = items[i]!
      const exp = approvedGrant.approvedItems[i]!
      if (
        cur.slotIndex !== exp.slotIndex ||
        cur.role !== exp.role ||
        cur.absPath !== exp.absPath ||
        cur.sha256 !== exp.sha256 ||
        cur.byteSize !== exp.byteSize ||
        !approvedGrant.verifiedFiles.has(cur.absPath)
      ) {
        throw new Error(
          `槽位 #${cur.slotIndex + 1}（${cur.fileName}）与已确认的上传计划不一致，已中止整组上传（0 个文件发出）。`,
        )
      }
    }
  }

  // Deduplicate identical local files AFTER whole-batch verification passes
  const uniqueItems: PlannedUploadFile[] = []
  const seenPaths = new Set<string>()
  for (const item of items) {
    if (!seenPaths.has(item.absPath)) {
      seenPaths.add(item.absPath)
      uniqueItems.push(item)
    }
  }

  const urlByAbsPath = new Map<string, string>()
  const ttlSeconds = cfg.signedUrlTtlSeconds ?? 3600
  let uploadedCount = 0

  for (const item of uniqueItems) {
    try {
      const verified = approvedGrant?.verifiedFiles.get(item.absPath)
      const bytesToSend = verified ? verified.bytes : item.bytes
      const obj = await adapter.upload(
        {
          bytes: bytesToSend,
          mime: item.mimeType,
          kind: item.mediaKind,
        },
        signal,
      )
      const readInfo = await adapter.getReadUrl(obj, ttlSeconds, signal)
      urlByAbsPath.set(item.absPath, readInfo.url)
      uploadedCount++
    } catch (err) {
      const cleanMsg = redactSensitiveUrls(err instanceof Error ? err.message : String(err))
      if (uploadedCount > 0 && targetProvider === 'free-temp') {
        throw new Error(
          `部分文件上传失败：已有 ${uploadedCount}/${uniqueItems.length} 个文件发送至 tmpfiles.org（已发出的数据无法撤回），已立即停止剩余文件上传与模型提交。原因：${cleanMsg}`,
        )
      }
      throw new Error(cleanMsg)
    }
  }

  return {
    urlByAbsPath,
    provider: targetProvider,
  }
}
