import React from 'react'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'dsh-plugin-lyrouter-media'
export const inject = ['slots', 'sidebarRightTabs']

const TAB_ID = 'dsh-plugin-lyrouter-media'
const TAB_KIND = 'lyrouter-studio'

interface DshSidebarRightLike {
  focusedTarget?: (el?: Element | null) => unknown
  commandTarget?: (el?: Element | null) => unknown
  toggleFullscreen?: (target: unknown) => void
}

function StudioIcon({ size = 18, className }: { size?: number; className?: string }): React.ReactElement {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className,
      'aria-hidden': 'true',
    },
    React.createElement('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }),
    React.createElement('circle', { cx: 8.5, cy: 8.5, r: 1.5 }),
    React.createElement('path', { d: 'M21 15l-5-5L5 21' }),
  )
}

function createStudioFrameComponent(
  getSidebarRight: () => DshSidebarRightLike | undefined,
): React.ComponentType<Record<string, unknown>> {
  return function LyRouterStudioFrame(): React.ReactElement {
    const studioUrl =
      typeof window !== 'undefined' && window.location.protocol !== 'file:'
        ? '/api/lyrouter-media/studio'
        : 'http://127.0.0.1:3842/api/lyrouter-media/studio'

    const iframeRef = React.useRef<HTMLIFrameElement | null>(null)

    React.useEffect(() => {
      const iframeEl = iframeRef.current
      if (!iframeEl) return

      const panelEl = iframeEl.closest('[data-sidebar-right-panel]') as HTMLElement | null
      const postCurrentState = () => {
        const isFs = panelEl?.dataset.sidebarRightPanel === 'fullscreen'
        iframeEl.contentWindow?.postMessage(
          { type: 'lyrouter:fullscreen-state', fullscreen: isFs },
          '*',
        )
      }

      // Sync live fullscreen state whenever user clicks either DSH's native [⛶] button or Studio's button
      let observer: MutationObserver | undefined
      if (panelEl && typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(postCurrentState)
        observer.observe(panelEl, {
          attributes: true,
          attributeFilter: ['data-sidebar-right-panel'],
        })
      }

      const onLoad = () => postCurrentState()
      iframeEl.addEventListener('load', onLoad)

      const onMessage = (ev: MessageEvent) => {
        const iframeWin = iframeEl.contentWindow
        if (!iframeWin || ev.source !== iframeWin) return
        const data = ev.data as { type?: string; fullscreen?: boolean } | null
        if (!data) return

        if (data.type === 'lyrouter:query-fullscreen') {
          postCurrentState()
          return
        }

        if (data.type !== 'lyrouter:set-fullscreen') return

        const currentPanel = iframeEl.closest('[data-sidebar-right-panel]') as HTMLElement | null
        const currentlyFs = currentPanel?.dataset.sidebarRightPanel === 'fullscreen'
        const wantFs = typeof data.fullscreen === 'boolean' ? data.fullscreen : !currentlyFs

        if (wantFs === currentlyFs) {
          postCurrentState()
          return
        }

        // 1. Official DeepSeek Harness SidebarRightController API
        let handled = false
        const sr = getSidebarRight()
        if (sr && typeof sr.toggleFullscreen === 'function') {
          const target =
            (typeof sr.focusedTarget === 'function' ? sr.focusedTarget(iframeEl) : undefined) ??
            (typeof sr.commandTarget === 'function' ? sr.commandTarget(iframeEl) : undefined)
          if (target) {
            sr.toggleFullscreen(target)
            handled = true
          }
        }

        // 2. Direct fallback: click DSH's own chrome fullscreen button in this session panel
        if (!handled) {
          const sessionRoot = iframeEl.closest('[data-sidebar-right-session]')
          const chromeBtn = sessionRoot?.querySelector<HTMLButtonElement>(
            'button[data-sidebar-right-mode]',
          )
          if (chromeBtn) {
            chromeBtn.click()
            handled = true
          }
        }

        requestAnimationFrame(postCurrentState)
      }

      window.addEventListener('message', onMessage)
      return () => {
        observer?.disconnect()
        iframeEl.removeEventListener('load', onLoad)
        window.removeEventListener('message', onMessage)
      }
    }, [])

    return React.createElement('iframe', {
      ref: iframeRef,
      src: studioUrl,
      title: 'LYRouter Studio',
      allow: 'clipboard-read; clipboard-write; fullscreen',
      allowFullScreen: true,
      style: {
        width: '100%',
        height: '100%',
        border: 'none',
        display: 'block',
        background: '#0b0d12',
      },
    })
  }
}

function LyRouterStudioTitle(): React.ReactElement {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(StudioIcon, { size: 14 }),
    ' LYRouter Studio',
  )
}

export function apply(ctx: Context): void {
  const StudioFrame = createStudioFrameComponent(
    () => (ctx as unknown as { sidebarRight?: DshSidebarRightLike }).sidebarRight,
  )

  const sidebarRightTabs = (ctx as unknown as {
    sidebarRightTabs?: {
      register: (def: Record<string, unknown>) => () => void
    }
  }).sidebarRightTabs

  const slots = (ctx as unknown as {
    slots?: {
      inject: (slotName: string, cb: () => () => void) => () => void
      register: (
        spec: Record<string, unknown>,
        component: React.ComponentType<Record<string, unknown>>,
      ) => () => void
    }
  }).slots

  if (sidebarRightTabs && typeof sidebarRightTabs.register === 'function') {
    ctx.effect(() =>
      sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        keepMounted: true,
        priority: 'extension',
        title: () => 'LYRouter Studio',
        guide: [
          {
            id: 'lyrouter-studio-entry',
            order: 40,
            icon: StudioIcon,
            title: () => 'LYRouter 多模态画布',
            description: () => '无限画布文生图、改图、生视频、个性化参数与图床管理',
          },
        ],
      }),
    )
  }

  if (slots && typeof slots.register === 'function') {
    if (typeof slots.inject === 'function') {
      ctx.effect(() =>
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, StudioFrame),
        ),
      )
      ctx.effect(() =>
        slots.inject('sidebar.right.pane.tab.title', () =>
          slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, LyRouterStudioTitle),
        ),
      )
    } else {
      ctx.effect(() =>
        slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, StudioFrame),
      )
    }
  }
}
