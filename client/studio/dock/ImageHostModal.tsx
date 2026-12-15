import React, { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  PlugZap,
  Save,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react'
import { api } from '../api.js'
import type { HostProbeResult, StudioStatusResponse } from '../types.js'

type HostProvider = StudioStatusResponse['imageHost']['provider']

interface Props {
  status?: StudioStatusResponse['imageHost']
  triggeredLocalPaths?: string[]
  onSave: (payload: Record<string, unknown>) => Promise<void>
  onCopyAgentGuidance: (localPaths?: string[]) => void
  onClose: () => void
}

export function ImageHostModal({
  status,
  triggeredLocalPaths,
  onSave,
  onCopyAgentGuidance,
  onClose,
}: Props) {
  const initialProvider: HostProvider = status?.provider ?? 'none'
  const [provider, setProvider] = useState<HostProvider>(initialProvider)
  const [uploadMode, setUploadMode] = useState<'auto' | 'always-host' | 'data-uri-only'>(
    status?.uploadMode ?? 'auto',
  )
  const [accessMode, setAccessMode] = useState<'signed-get' | 'public'>(
    status?.accessMode ?? 'signed-get',
  )
  const [signedUrlTtlSeconds, setSignedUrlTtlSeconds] = useState<number>(
    status?.signedUrlTtlSeconds ?? 3600,
  )
  const [bucket, setBucket] = useState(status?.bucket ?? '')
  const [region, setRegion] = useState(status?.region ?? '')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [customDomain, setCustomDomain] = useState(status?.customDomain ?? '')
  const [endpoint, setEndpoint] = useState(status?.endpoint ?? '')
  const [addressingStyle, setAddressingStyle] = useState<'virtual-hosted' | 'path'>(
    status?.addressingStyle ?? 'virtual-hosted',
  )
  const [secretToken, setSecretToken] = useState('')
  const [fileFieldName, setFileFieldName] = useState(status?.fileFieldName ?? '')
  const [responseUrlPath, setResponseUrlPath] = useState(status?.responseUrlPath ?? '')
  const [allowedDownloadHosts, setAllowedDownloadHosts] = useState(
    status?.allowedDownloadHosts?.join(', ') ?? '',
  )

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [tempTestConfirmOpen, setTempTestConfirmOpen] = useState(false)
  const [probeResult, setProbeResult] = useState<HostProbeResult | null>(null)
  const [error, setError] = useState('')

  const handleSwitchProvider = (nextProv: HostProvider) => {
    setProvider(nextProv)
    setProbeResult(null)
    setTempTestConfirmOpen(false)
    setError('')
    // Reset provider-specific draft fields so old endpoints/buckets/keys never leak across providers
    if (nextProv === initialProvider) {
      setBucket(status?.bucket ?? '')
      setRegion(status?.region ?? (nextProv === 'r2' ? 'auto' : ''))
      setCustomDomain(status?.customDomain ?? '')
      setEndpoint(status?.endpoint ?? '')
      setAddressingStyle(status?.addressingStyle ?? (nextProv === 'r2' ? 'path' : 'virtual-hosted'))
      setAccessMode(status?.accessMode ?? 'signed-get')
      setSignedUrlTtlSeconds(status?.signedUrlTtlSeconds ?? 3600)
      setFileFieldName(status?.fileFieldName ?? '')
      setResponseUrlPath(status?.responseUrlPath ?? '')
      setAllowedDownloadHosts(status?.allowedDownloadHosts?.join(', ') ?? '')
    } else {
      setBucket('')
      setRegion(nextProv === 'r2' ? 'auto' : '')
      setCustomDomain('')
      setEndpoint('')
      setAddressingStyle(nextProv === 'r2' ? 'path' : 'virtual-hosted')
      setAccessMode('signed-get')
      setSignedUrlTtlSeconds(3600)
      setFileFieldName('')
      setResponseUrlPath('')
      setAllowedDownloadHosts('')
    }
    setAccessKeyId('')
    setSecretToken('')
    // Never auto-switch away from `data-uri-only`!
  }

  const applyMigrationSuggestion = () => {
    const sug = status?.migrationSuggestion
    if (!sug) return
    setProvider(sug.targetProvider)
    setBucket(sug.bucket ?? '')
    setRegion(sug.region ?? '')
    setEndpoint('')
    setCustomDomain('')
    setAccessMode('signed-get')
    setAccessKeyId('')
    setSecretToken('')
    setProbeResult(null)
    setError('')
  }

  const buildCurrentPayload = () => {
    const base: Record<string, unknown> = {
      provider,
      uploadMode,
    }
    if (provider === 'oss' || provider === 'cos' || provider === 's3' || provider === 'r2') {
      base.accessMode = accessMode
      base.signedUrlTtlSeconds = signedUrlTtlSeconds
      base.bucket = bucket.trim() || undefined
      base.region = region.trim() || undefined
      if (accessKeyId.trim()) base.accessKeyId = accessKeyId.trim()
      if (secretToken.trim()) base.secretToken = secretToken.trim()
      if (provider === 'oss' || provider === 's3' || provider === 'r2') {
        base.customDomain = customDomain.trim() || ''
      }
      if (provider === 's3' || provider === 'r2') {
        base.endpoint = endpoint.trim() || undefined
        base.addressingStyle = provider === 'r2' ? 'path' : addressingStyle
      }
    } else if (provider === 'webhook') {
      base.endpoint = endpoint.trim() || undefined
      base.fileFieldName = fileFieldName.trim() || undefined
      base.responseUrlPath = responseUrlPath.trim() || undefined
      base.allowedDownloadHosts = allowedDownloadHosts
        .split(/[\s,]+/)
        .map(s => s.trim())
        .filter(Boolean)
      if (secretToken.trim()) base.secretToken = secretToken.trim()
    }
    return base
  }

  const executeConnectivityProbe = async (confirmTempTest = false) => {
    setTesting(true)
    setTempTestConfirmOpen(false)
    setError('')
    setProbeResult(null)
    try {
      const res = await api.testImageHost({
        ...buildCurrentPayload(),
        ...(confirmTempTest ? { confirmTempTest: true } : {}),
      })
      setProbeResult(res.probe)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTesting(false)
    }
  }

  const handleClickTest = () => {
    if (provider === 'free-temp') {
      setTempTestConfirmOpen(true)
      setProbeResult(null)
      setError('')
      return
    }
    void executeConnectivityProbe(false)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      await onSave(buildCurrentPayload())
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const isSameSavedProvider = provider === initialProvider

  const renderStageRow = (
    label: string,
    stage: HostProbeResult['upload'],
  ) => (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11.5 }}>
      {stage.ok ? (
        <CheckCircle2 size={13} color="#34d399" style={{ marginTop: 2, flexShrink: 0 }} />
      ) : (
        <XCircle size={13} color="#f87171" style={{ marginTop: 2, flexShrink: 0 }} />
      )}
      <span>
        <strong>{label}：</strong>
        {stage.message}
      </span>
    </div>
  )

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        style={{ width: 'min(560px, 96vw)', maxHeight: '90vh', overflowY: 'auto' }}
        onClick={e => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={17} color="#818cf8" />
            参考素材托管
          </span>
          <button type="button" className="mini-btn" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        <div className="callout-box">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, marginBottom: 4 }}>
            <AlertTriangle size={14} /> 什么时候需要托管？
          </div>
          默认优先将本地参考图片直接提交给模型（直传仍会将素材发送给 LYRouter 与上游模型服务）。仅当提交
          <strong>参考视频/音频</strong>、超大图片组，或需要公网 HTTPS 链接时才使用托管服务。推荐使用私有桶限时签名（阿里云 OSS / 腾讯云 COS / S3 / R2），未配置或未确认前本插件
          <strong>绝不会静默外传</strong>本地素材。
          {triggeredLocalPaths && triggeredLocalPaths.length > 0 && (
            <div style={{ marginTop: 6, fontSize: 11.5 }}>
              当前涉及文件：<code>{triggeredLocalPaths.join(', ')}</code>
            </div>
          )}
        </div>

        {status?.migrationNotice && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 9,
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(251, 191, 36, 0.35)',
              color: '#fde68a',
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            {status.migrationNotice}
          </div>
        )}

        {status?.migrationSuggestion && provider === 's3' && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 9,
              background: 'rgba(99, 102, 241, 0.14)',
              border: '1px solid rgba(129, 140, 248, 0.35)',
              color: '#c7d2fe',
              fontSize: 12,
              lineHeight: 1.5,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div>{status.migrationSuggestion.note}</div>
            <div>
              <button type="button" className="mini-btn" onClick={applyMigrationSuggestion}>
                迁移预览：填入「{status.migrationSuggestion.targetProvider === 'oss' ? '阿里云 OSS' : '腾讯云 COS'}」表单（需补密钥并测试后保存）
              </button>
            </div>
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div className="field-card">
            <label className="field-label">托管服务</label>
            <select
              className="field-select"
              value={provider}
              onChange={e => handleSwitchProvider(e.target.value as HostProvider)}
            >
              <option value="none">直接提交给模型，不使用图床</option>
              <option value="oss">阿里云 OSS（私有桶限时签名）</option>
              <option value="cos">腾讯云 COS（私有桶限时签名）</option>
              <option value="r2">Cloudflare R2</option>
              <option value="s3">AWS S3 / S3 兼容存储</option>
              <option value="webhook">自定义 Multipart Webhook</option>
              <option value="free-temp">tmpfiles.org（第三方免费临时托管，每次上传前确认）</option>
            </select>
          </div>

          <div className="field-card">
            <label className="field-label">本地参考素材策略</label>
            <select
              className="field-select"
              value={uploadMode}
              onChange={e => setUploadMode(e.target.value as typeof uploadMode)}
            >
              <option value="auto">智能自动（支持直传优先直传，必要时托管）</option>
              <option value="always-host">始终先上传托管再提交模型</option>
              <option value="data-uri-only">仅直传，不使用图床</option>
            </select>
          </div>
        </div>

        {/* Persistent inline privacy risk warning for tmpfiles.org */}
        {provider === 'free-temp' && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(248, 113, 113, 0.42)',
              color: '#fecaca',
              fontSize: 12,
              lineHeight: 1.6,
              wordBreak: 'break-word',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: '#fca5a5', marginBottom: 4 }}>
              <ShieldAlert size={14} /> 第三方服务，存在数据泄漏风险
            </div>
            免费临时托管由第三方 tmpfiles.org 提供。上传后，第三方会收到文件，获得链接的人也可能查看、下载或转发文件。请勿上传含有个人隐私、证件、人脸、客户资料、未公开设计稿或商业秘密的图片、音频和视频。文件保留时间由第三方决定，LYRouter 无法保证按时删除或彻底清除副本。
            <div style={{ marginTop: 6, fontSize: 11.5, color: '#fde68a' }}>
              说明：保存此选项仅记录偏好，不会自动上传。每次实际上传图片或音视频前均会弹出本次真实文件清单供你单独确认（单文件上限 50 MB；大文件或正式生产建议改用 OSS / COS / R2）。
            </div>
          </div>
        )}

        {/* Alibaba Cloud OSS Form */}
        {provider === 'oss' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field-card">
              <label className="field-label">Bucket 名称</label>
              <input
                className="field-input"
                value={bucket}
                onChange={e => setBucket(e.target.value)}
                placeholder="例如 my-media-bucket"
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">地域 ID（不带 oss- 前缀）</label>
              <input
                className="field-input"
                value={region}
                onChange={e => setRegion(e.target.value)}
                placeholder="例如 cn-hangzhou"
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                AccessKey ID
                {isSameSavedProvider && status?.accessKeyIdMasked ? `（已设 ${status.accessKeyIdMasked}，留空保持）` : ''}
              </label>
              <input
                className="field-input"
                value={accessKeyId}
                onChange={e => setAccessKeyId(e.target.value)}
                placeholder={isSameSavedProvider && status?.hasAccessKeyId ? '留空沿用当前 AccessKey ID' : 'LTAI...'}
                required={!isSameSavedProvider || !status?.hasAccessKeyId}
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                AccessKey Secret
                {isSameSavedProvider && status?.hasSecret ? '（已加密保存，留空保持）' : ''}
              </label>
              <input
                type="password"
                className="field-input"
                value={secretToken}
                onChange={e => setSecretToken(e.target.value)}
                placeholder="写入 DSH 原生凭证库，不落明文"
                required={!isSameSavedProvider || !status?.hasSecret}
              />
            </div>
            <div className="field-card">
              <label className="field-label">读取方式</label>
              <select
                className="field-select"
                value={accessMode}
                onChange={e => setAccessMode(e.target.value as 'signed-get' | 'public')}
              >
                <option value="signed-get">私有桶限时签名链接（推荐）</option>
                <option value="public">公开读取（仅限已显式公开的桶）</option>
              </select>
            </div>
            <div className="field-card">
              <label className="field-label">签名有效期（秒，建议 3600）</label>
              <input
                type="number"
                min={60}
                max={86400}
                className="field-input"
                value={signedUrlTtlSeconds}
                onChange={e => setSignedUrlTtlSeconds(Number(e.target.value) || 3600)}
              />
            </div>
            <div className="field-card" style={{ gridColumn: '1 / -1' }}>
              <label className="field-label">已绑定 HTTPS 自定义域名（CNAME，可选）</label>
              <input
                className="field-input"
                value={customDomain}
                onChange={e => setCustomDomain(e.target.value)}
                placeholder="https://media.example.com（2025-03-20 后新开账号内地桶遇默认域名受限时填写）"
              />
              <div className="field-desc">
                建议对专用前缀 <code>lyrouter-ref/v2/</code> 配置按天过期的生命周期规则（如 1 天），链接失效不代表对象自动删除。
              </div>
            </div>
          </div>
        )}

        {/* Tencent Cloud COS Form */}
        {provider === 'cos' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field-card">
              <label className="field-label">完整桶名（含 APPID）</label>
              <input
                className="field-input"
                value={bucket}
                onChange={e => setBucket(e.target.value)}
                placeholder="例如 demo-1250000000"
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">地域（Region）</label>
              <input
                className="field-input"
                value={region}
                onChange={e => setRegion(e.target.value)}
                placeholder="例如 ap-guangzhou"
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                SecretId
                {isSameSavedProvider && status?.accessKeyIdMasked ? `（已设 ${status.accessKeyIdMasked}，留空保持）` : ''}
              </label>
              <input
                className="field-input"
                value={accessKeyId}
                onChange={e => setAccessKeyId(e.target.value)}
                placeholder={isSameSavedProvider && status?.hasAccessKeyId ? '留空沿用当前 SecretId' : 'AKID...'}
                required={!isSameSavedProvider || !status?.hasAccessKeyId}
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                SecretKey
                {isSameSavedProvider && status?.hasSecret ? '（已加密保存，留空保持）' : ''}
              </label>
              <input
                type="password"
                className="field-input"
                value={secretToken}
                onChange={e => setSecretToken(e.target.value)}
                placeholder="写入 DSH 原生凭证库，不落明文"
                required={!isSameSavedProvider || !status?.hasSecret}
              />
            </div>
            <div className="field-card">
              <label className="field-label">读取方式</label>
              <select
                className="field-select"
                value={accessMode}
                onChange={e => setAccessMode(e.target.value as 'signed-get' | 'public')}
              >
                <option value="signed-get">私有桶限时签名链接（推荐）</option>
                <option value="public">公开读取（仅限已显式公开的桶）</option>
              </select>
            </div>
            <div className="field-card">
              <label className="field-label">签名有效期（秒，建议 3600）</label>
              <input
                type="number"
                min={60}
                max={86400}
                className="field-input"
                value={signedUrlTtlSeconds}
                onChange={e => setSignedUrlTtlSeconds(Number(e.target.value) || 3600)}
              />
            </div>
            <div className="field-desc" style={{ gridColumn: '1 / -1' }}>
              采用标准虚拟托管地址 <code>BucketName-APPID.cos.region.myqcloud.com</code>，建议对专用前缀 <code>lyrouter-ref/v2/</code> 设置 1 天生命周期规则自动清理。
            </div>
          </div>
        )}

        {/* Cloudflare R2 / AWS S3 Form */}
        {(provider === 'r2' || provider === 's3') && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field-card" style={{ gridColumn: '1 / -1' }}>
              <label className="field-label">
                {provider === 'r2'
                  ? 'R2 账户 Endpoint（如 https://<account_id>.r2.cloudflarestorage.com）'
                  : 'S3 Endpoint（如 https://s3.us-east-1.amazonaws.com）'}
              </label>
              <input
                className="field-input"
                value={endpoint}
                onChange={e => setEndpoint(e.target.value)}
                placeholder="https://..."
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">Bucket 名称</label>
              <input
                className="field-input"
                value={bucket}
                onChange={e => setBucket(e.target.value)}
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">{provider === 'r2' ? 'Region（R2 固定 auto）' : 'Region（如 us-east-1）'}</label>
              <input
                className="field-input"
                value={region}
                onChange={e => setRegion(e.target.value)}
                placeholder={provider === 'r2' ? 'auto' : 'us-east-1'}
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                Access Key ID
                {isSameSavedProvider && status?.accessKeyIdMasked ? `（已设 ${status.accessKeyIdMasked}，留空保持）` : ''}
              </label>
              <input
                className="field-input"
                value={accessKeyId}
                onChange={e => setAccessKeyId(e.target.value)}
                required={!isSameSavedProvider || !status?.hasAccessKeyId}
              />
            </div>
            <div className="field-card">
              <label className="field-label">
                Secret Access Key
                {isSameSavedProvider && status?.hasSecret ? '（已加密保存，留空保持）' : ''}
              </label>
              <input
                type="password"
                className="field-input"
                value={secretToken}
                onChange={e => setSecretToken(e.target.value)}
                placeholder="写入 DSH 原生凭证库"
                required={!isSameSavedProvider || !status?.hasSecret}
              />
            </div>
            <div className="field-card">
              <label className="field-label">读取方式</label>
              <select
                className="field-select"
                value={accessMode}
                onChange={e => setAccessMode(e.target.value as 'signed-get' | 'public')}
              >
                <option value="signed-get">私有桶限时签名（推荐）</option>
                <option value="public">公开访问域名</option>
              </select>
            </div>
            {provider === 's3' ? (
              <div className="field-card">
                <label className="field-label">寻址方式</label>
                <select
                  className="field-select"
                  value={addressingStyle}
                  onChange={e => setAddressingStyle(e.target.value as 'virtual-hosted' | 'path')}
                >
                  <option value="virtual-hosted">Virtual-Hosted（推荐）</option>
                  <option value="path">Path-Style（MinIO / 兼容服务）</option>
                </select>
              </div>
            ) : (
              <div className="field-card">
                <label className="field-label">签名有效期（秒）</label>
                <input
                  type="number"
                  min={60}
                  max={86400}
                  className="field-input"
                  value={signedUrlTtlSeconds}
                  onChange={e => setSignedUrlTtlSeconds(Number(e.target.value) || 3600)}
                />
              </div>
            )}
            {accessMode === 'public' && (
              <div className="field-card" style={{ gridColumn: '1 / -1' }}>
                <label className="field-label">公开访问域名（Public Base URL）</label>
                <input
                  className="field-input"
                  value={customDomain}
                  onChange={e => setCustomDomain(e.target.value)}
                  placeholder="https://pub-xxx.r2.dev"
                  required={provider === 'r2' && accessMode === 'public'}
                />
              </div>
            )}
          </div>
        )}

        {/* Custom Multipart Webhook Form */}
        {provider === 'webhook' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field-card" style={{ gridColumn: '1 / -1' }}>
              <label className="field-label">自定义 Multipart 上传接口 URL</label>
              <input
                className="field-input"
                value={endpoint}
                onChange={e => setEndpoint(e.target.value)}
                placeholder="https://upload.example.com/api/upload"
                required
              />
            </div>
            <div className="field-card">
              <label className="field-label">文件表单字段名</label>
              <input
                className="field-input"
                value={fileFieldName}
                onChange={e => setFileFieldName(e.target.value)}
                placeholder="默认 file"
              />
            </div>
            <div className="field-card">
              <label className="field-label">响应 JSON URL 路径</label>
              <input
                className="field-input"
                value={responseUrlPath}
                onChange={e => setResponseUrlPath(e.target.value)}
                placeholder="如 data.url"
              />
            </div>
            <div className="field-card" style={{ gridColumn: '1 / -1' }}>
              <label className="field-label">允许的下载域名（可选，逗号分隔；默认仅允许上传接口同域名）</label>
              <input
                className="field-input"
                value={allowedDownloadHosts}
                onChange={e => setAllowedDownloadHosts(e.target.value)}
                placeholder="例如 cdn.example.com"
              />
            </div>
            <div className="field-card" style={{ gridColumn: '1 / -1' }}>
              <label className="field-label">
                鉴权 Token（可选{isSameSavedProvider && status?.hasSecret ? '，已保存，留空保持' : ''}）
              </label>
              <input
                type="password"
                className="field-input"
                value={secretToken}
                onChange={e => setSecretToken(e.target.value)}
                placeholder="写入 DSH 原生凭证库"
              />
            </div>
          </div>
        )}

        {/* Dedicated confirmation prompt for tmpfiles.org synthetic probe */}
        {tempTestConfirmOpen && provider === 'free-temp' && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(251, 191, 36, 0.45)',
              color: '#fde68a',
              fontSize: 12,
              lineHeight: 1.55,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div>
              将向第三方 <strong>tmpfiles.org</strong> 上传插件生成的测试图片。第三方可访问该文件，存在数据泄漏风险。请勿使用隐私数据。本次测试不会发送你的素材，也不会授权后续上传。
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setTempTestConfirmOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="mini-btn amber"
                disabled={testing}
                onClick={() => void executeConnectivityProbe(true)}
              >
                仅上传测试图
              </button>
            </div>
          </div>
        )}

        {/* 4-Stage Probe Result Card (NO full signed URL echoed!) */}
        {probeResult && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
              padding: '10px 12px',
              borderRadius: 10,
              background: probeResult.ok ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
              border: `1px solid ${probeResult.ok ? 'rgba(52, 211, 153, 0.35)' : 'rgba(248, 113, 113, 0.38)'}`,
              color: probeResult.ok ? '#a7f3d0' : '#fecaca',
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600 }}>
              {probeResult.ok ? '✅ 连通性验证通过' : '❌ 连通性验证未通过'}（耗时 {probeResult.elapsedMs} ms）
            </div>
            {renderStageRow('1. 上传', probeResult.upload)}
            {renderStageRow('2. 独立读取', probeResult.read)}
            {renderStageRow('3. 内容校验', probeResult.verify)}
            {renderStageRow('4. 测试清理', probeResult.cleanup)}
            <div style={{ fontSize: 11.5, color: '#cbd5e1', marginTop: 2 }}>
              {probeResult.summary}
            </div>
          </div>
        )}

        {error && <div style={{ color: '#f87171', fontSize: 12, lineHeight: 1.5 }}>{error}</div>}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onCopyAgentGuidance(triggeredLocalPaths)}
          >
            <Copy size={13} /> 复制指令给左侧 Agent
          </button>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {provider !== 'none' && (
              <button
                type="button"
                className="icon-btn"
                disabled={testing || saving}
                onClick={handleClickTest}
              >
                <PlugZap size={13} /> {testing ? '测试中...' : '测试连通性'}
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="icon-btn primary" disabled={saving || testing}>
              <Save size={13} /> {saving ? '保存中...' : '保存配置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
