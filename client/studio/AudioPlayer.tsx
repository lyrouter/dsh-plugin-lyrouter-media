import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Pause, Play } from 'lucide-react'
import { MAX_AUDIO_BYTES } from '../../src/audio-inspection.js'

interface Props {
  src: string
  name: string
  durationMs?: number
  compact?: boolean
}

export function formatAudioTime(durationMs?: number) {
  if (durationMs == null || !Number.isFinite(durationMs)) return '--:--'
  const sec = Math.max(0, Math.round(durationMs / 1000))
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
}

let active: { audio: HTMLAudioElement; controller: AbortController } | undefined
const contain = (event: React.SyntheticEvent) => event.stopPropagation()

function stopPreview(audio: HTMLAudioElement) {
  if (active?.audio === audio) {
    active.controller.abort()
    active = undefined
  }
  audio.pause()
}

function releaseSource(audio: HTMLAudioElement) {
  const url = audio.getAttribute('src')
  if (!url) return
  audio.removeAttribute('src')
  audio.load()
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

// Harness can play a local dsh-app: stream but report an empty seek range.
// Load at most one permitted clip for the full player, only after a user click.
async function localPreview(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal, headers: { Range: `bytes=0-${MAX_AUDIO_BYTES}` } })
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_AUDIO_BYTES) {
    await response.body?.cancel()
    throw new Error('音频不可读或超过 15 MB')
  }
  const blob = await response.blob()
  if (!blob.size || blob.size > MAX_AUDIO_BYTES) throw new Error('音频不可读或超过 15 MB')
  return blob
}

/** The card and its dock references share one preview at a time. Assign
 * src only on explicit play, so even restored external links stay idle. */
export function AudioPlayer({ src, name, durationMs, compact = false }: Props) {
  const player = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState(false)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(durationMs)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const audio = player.current!
    const stop = () => stopPreview(audio)
    const hide = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', stop)
    setPosition(0)
    setDuration(durationMs)
    setError(false)
    setReady(false)
    setPlaying(false)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', stop)
      stop()
      releaseSource(audio)
    }
  }, [src, durationMs])
  const toggle = async () => {
    const audio = player.current!
    if (!audio.paused) { stopPreview(audio); return }
    if (active) stopPreview(active.audio)
    const controller = new AbortController()
    active = { audio, controller }
    try {
      if (!audio.hasAttribute('src') || error) {
        setError(false)
        setReady(false)
        releaseSource(audio)
        if (!compact && src.startsWith('/api/lyrouter-media/files?')) {
          const blob = await localPreview(src, controller.signal)
          if (controller.signal.aborted) return
          audio.src = URL.createObjectURL(blob)
        } else {
          audio.src = src
        }
      }
      await audio.play()
    } catch (err) {
      if (!controller.signal.aborted && !(err instanceof DOMException && err.name === 'AbortError')) setError(true)
    }
  }
  const label = (error ? '试听失败，点击重试' : playing ? '暂停' : '试听') + ' ' + name
  return (
    <span className={`audio-player nodrag nopan nowheel${compact ? ' compact' : ''}`}
      onPointerDown={contain} onMouseDown={contain} onDoubleClick={contain}
      onClick={contain} onKeyDown={contain} onTouchStart={contain}>
      <audio ref={player} preload="none" onPlay={() => setPlaying(true)} onLoadedMetadata={() => setReady(true)}
        onPause={() => setPlaying(false)} onError={() => { setPlaying(false); setError(true) }}
        onDurationChange={e => {
          if (Number.isFinite(e.currentTarget.duration)) setDuration(Math.round(e.currentTarget.duration * 1000))
        }}
        onTimeUpdate={e => setPosition(Math.round(e.currentTarget.currentTime * 1000))} />
      <button type="button" className="audio-play" aria-label={label} title={label} disabled={!src}
        data-playing={playing || undefined} data-error={error || undefined}
        onClick={toggle}>
        {error ? <AlertTriangle size={13} /> : playing ? <Pause size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
      </button>
      {!compact && <>
        <input type="range" aria-label={`试听进度 ${name}`} min={0} max={duration || 1} value={position}
          style={{ '--played': (duration ? Math.min(100, 100 * position / duration) : 0) + '%' } as React.CSSProperties}
          disabled={!duration || !ready} step={1}
          onChange={e => {
            const ms = Number(e.currentTarget.value)
            player.current!.currentTime = ms / 1000
            setPosition(ms)
          }} />
        <span className="audio-time">{formatAudioTime(position)} / {formatAudioTime(duration)}</span>
      </>}
    </span>
  )
}
