import React, { useState } from 'react'
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react'
import type { StudioStatusResponse } from '../types.js'

interface Props {
  credential?: StudioStatusResponse['credential']
  reason?: string
  onSaveApiKey: (apiKey: string) => Promise<void>
  onRecheck: () => Promise<void>
  onDismiss: () => void
}

export function OnboardingCard({
  credential,
  reason,
  onSaveApiKey,
  onRecheck,
  onDismiss,
}: Props) {
  const isConfigured = credential?.configured === true
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [errMsg, setErrMsg] = useState<string | undefined>()

  const handleSave = async () => {
    if (!apiKeyInput.trim()) return
    setSaving(true)
    setErrMsg(undefined)
    try {
      await onSaveApiKey(apiKeyInput.trim())
      setApiKeyInput('')
      if (isConfigured) {
        onDismiss()
      }
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleCopyBaseUrl = async () => {
    try {
      await navigator.clipboard.writeText('https://api.lyrouter.com/v1')
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    } catch {
      window.prompt('复制 LYRouter 网关地址:', 'https://api.lyrouter.com/v1')
    }
  }

  return (
    <div className="onboarding-overlay" onClick={onDismiss}>
      <div className="onboarding-card" onClick={e => e.stopPropagation()}>
        <div className="onboarding-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <div className="onboarding-logo">
              <Sparkles size={16} color="#c7d2fe" />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: '#fff' }}>
                {isConfigured ? 'LYRouter API 密钥管理与更新' : '欢迎使用 LYRouter Studio'}
              </h3>
              <div style={{ fontSize: 11.5, color: '#94a3b8', marginTop: 2 }}>
                {isConfigured
                  ? '可随时粘贴新密钥更新或热切换账号'
                  : '一站式调用 Seedream · Gemini 8K · GPT-Image · Seedance · HappyWan · MiniMax H3'}
              </div>
            </div>
          </div>
          <button type="button" className="mini-btn" onClick={onDismiss} title="关闭">
            <X size={13} />
          </button>
        </div>

        {isConfigured && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 11,
              background: 'rgba(34, 197, 94, 0.09)',
              border: '1px solid rgba(74, 222, 128, 0.28)',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              fontSize: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#86efac', fontWeight: 600 }}>
              <span className="status-dot ok" />
              <span>当前已安全连接：{credential?.baseUrl || 'https://api.lyrouter.com/v1'}</span>
            </div>
          </div>
        )}

        <div className="onboarding-section">
          <div className="onboarding-step-title">
            <KeyRound size={13} color="#a5b4fc" />
            <span>
              {isConfigured
                ? '更新 / 更换 LYRouter API Key'
                : '方式一：直接填入 LYRouter API Key（最快捷）'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="password"
              className="field-input"
              style={{ flex: 1, height: 34, fontSize: 12.5 }}
              placeholder={
                isConfigured
                  ? '粘贴新的 LYRouter API Key（sk-...）覆盖保存'
                  : '粘贴你的 LYRouter API Key（sk-...）'
              }
              value={apiKeyInput}
              onChange={e => setApiKeyInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && apiKeyInput.trim() && !saving) void handleSave()
              }}
            />
            <button
              type="button"
              className="icon-btn primary"
              style={{ height: 34, padding: '0 12px' }}
              disabled={saving || !apiKeyInput.trim()}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中...' : isConfigured ? '更新密钥' : '安全保存'}
            </button>
          </div>
          {errMsg && (
            <div style={{ fontSize: 11.5, color: '#fca5a5', marginTop: 4 }}>{errMsg}</div>
          )}
          <div className="onboarding-security-note">
            <ShieldCheck size={12} color="#4ade80" />
            <span>
              密钥通过 DeepSeek Harness 原生凭证库加密保存，严格锁定仅向{' '}
              <code>api.lyrouter.com</code> 鉴权，绝不修改你在 DeepSeek 中的对话模型配置。
            </span>
          </div>
        </div>

        <div className="onboarding-section">
          <div className="onboarding-step-title">
            <span>方式二：在 DeepSeek Harness「设置 → 模型」全局复用同一把 Key</span>
          </div>
          <ol className="onboarding-steps">
            <li>
              前往{' '}
              <a
                href="https://platform.lyrouter.com"
                target="_blank"
                rel="noreferrer"
                className="onboarding-link"
              >
                LYRouter 控制台 <ExternalLink size={10} />
              </a>{' '}
              创建并复制你的 API Key；
            </li>
            <li>
              在 DeepSeek Harness 左侧进入 <strong>设置 → 模型 → 添加模型服务商</strong>，网关地址填入：
              <button
                type="button"
                className="onboarding-copy-pill"
                onClick={() => void handleCopyBaseUrl()}
                title="点击复制 LYRouter API Base URL"
              >
                <code>https://api.lyrouter.com/v1</code>
                {copiedUrl ? <Check size={11} color="#4ade80" /> : <Copy size={11} />}
              </button>
            </li>
            <li>保存后点击下方「立即检测」，对话与多模态画布即可共享同一把 Key。</li>
          </ol>
        </div>

        {reason && (
          <div style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.45 }}>
            当前检测状态：{reason}
          </div>
        )}

        <div className="onboarding-footer">
          <a
            href="https://lyrouter.com"
            target="_blank"
            rel="noreferrer"
            className="onboarding-link"
            style={{ fontSize: 11.5 }}
          >
            访问官网 lyrouter.com <ExternalLink size={10} />
          </a>
          <div style={{ display: 'flex', gap: 7 }}>
            <button type="button" className="icon-btn" onClick={onDismiss}>
              {isConfigured ? '关闭' : '暂不配置'}
            </button>
            <button
              type="button"
              className="icon-btn primary"
              disabled={checking}
              onClick={async () => {
                setChecking(true)
                try {
                  await onRecheck()
                } finally {
                  setChecking(false)
                }
              }}
            >
              <RefreshCw size={12} style={checking ? { animation: 'spin 1s linear infinite' } : undefined} />
              {checking ? '检测中...' : isConfigured ? '重新检测凭证' : '已配好，立即检测'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
