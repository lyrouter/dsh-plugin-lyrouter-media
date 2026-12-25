import React from 'react'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'dsh-plugin-lyrouter-media'
export const inject = ['slots', 'sidebarRightTabs']

const TAB_ID = 'dsh-plugin-lyrouter-media'
const TAB_KIND = 'lyrouter-studio'

interface DshSidebarRightLike {
  mounted?: { getSnapshot(): string | undefined }
  openTab?: (kind: string) => void
  openTabFromTarget?: (kind: string, target: unknown) => void
  focusedTarget?: (el?: Element | null) => unknown
  commandTarget?: (el?: Element | null) => unknown
  toggleFullscreen?: (target: unknown) => void
}

interface Layout {
  panelInfo: { getSnapshot(): { activePanelId: string | null } }
  selectPanel(id: string | null): void
}

interface SessionUI {
  adapter?: { current?: { getSnapshot(): { key?: string } | undefined } }
}

interface PluginNavigation {
  openBundle?: (name: string) => void
  openList?: () => void
}

function openPluginPage(nav?: PluginNavigation): boolean {
  if (typeof nav?.openBundle === 'function') {
    try {
      nav.openBundle(TAB_ID)
      return true
    } catch {
      // A host reload can invalidate the detail view. Try the installed list.
    }
  }
  if (typeof nav?.openList !== 'function') return false
  try {
    nav.openList()
    return true
  } catch {
    return false
  }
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
  mainPanel = false,
  getNavigation?: () => PluginNavigation | undefined,
  currentSession?: () => string | undefined,
): React.ComponentType<Record<string, unknown>> {
  return function LyRouterStudioFrame(props = {}): React.ReactElement {
    const studioBase =
      typeof window !== 'undefined' && window.location.protocol !== 'file:'
        ? '/api/lyrouter-media/studio'
        : 'http://127.0.0.1:3842/api/lyrouter-media/studio'

    // Harness retains inactive tabs. Bind the frame to its owner, not the last focused chat.
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : currentSession?.()
    const studioUrl = studioBase + (mainPanel ? '?mode=main' : '?mode=right')
      + (sessionId ? '&sessionId=' + encodeURIComponent(sessionId) : '')
    const iframeRef = React.useRef<HTMLIFrameElement | null>(null)

    React.useEffect(() => {
      const iframeEl = iframeRef.current
      if (!iframeEl) return

      const panelEl = mainPanel ? null : iframeEl.closest('[data-sidebar-right-panel]') as HTMLElement | null
      const iframeOrigin = new URL(studioUrl, window.location.href).origin
      let intersecting = true
      const postCurrentState = () => {
        const nav = getNavigation?.()
        iframeEl.contentWindow?.postMessage({
          type: 'lyrouter:host-state',
          visible: intersecting && iframeEl.getClientRects().length > 0 && iframeEl.offsetWidth > 0 && iframeEl.offsetHeight > 0,
          canNavigate: typeof nav?.openBundle === 'function' || typeof nav?.openList === 'function',
        }, iframeOrigin)
        // The main canvas owns native fullscreen. A sidebar state message
        // would reset its button on visibility changes or state queries.
        if (mainPanel) return
        const isFs = panelEl?.dataset.sidebarRightPanel === 'fullscreen'
        iframeEl.contentWindow?.postMessage(
          { type: 'lyrouter:fullscreen-state', fullscreen: isFs },
          iframeOrigin,
        )
      }

      // Sync live fullscreen state whenever user clicks either DSH's native [⛶] button or Studio's button
      let observer: MutationObserver | undefined
      if (!mainPanel && panelEl && typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(postCurrentState)
        observer.observe(panelEl, {
          attributes: true,
          attributeFilter: ['data-sidebar-right-panel'],
        })
      }

      const visibility = new IntersectionObserver(entries => { intersecting = entries[0]?.isIntersecting === true; postCurrentState() })
      visibility.observe(iframeEl)
      const onLoad = () => postCurrentState()
      iframeEl.addEventListener('load', onLoad)

      const onMessage = (ev: MessageEvent) => {
        const iframeWin = iframeEl.contentWindow
        if (!iframeWin || ev.source !== iframeWin || ev.origin !== iframeOrigin) return
        const data = ev.data as { type?: string; fullscreen?: boolean } | null
        if (!data) return

        if (data.type === 'lyrouter:open-plugin') {
          if (!openPluginPage(getNavigation?.())) {
            iframeWin.postMessage({ type: 'lyrouter:plugin-navigation-failed' }, iframeOrigin)
          }
          return
        }
        if (mainPanel && data.type === 'lyrouter:set-fullscreen') return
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
        visibility.disconnect()
        iframeEl.removeEventListener('load', onLoad)
        window.removeEventListener('message', onMessage)
      }
    }, [studioUrl])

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
  // Cordis rejects direct property access for services outside inject. Resolve
  // optional controllers on demand, including after a host plugin reload.
  const services = ctx as unknown as {
    get(name: 'pluginNavigation'): PluginNavigation | undefined
    get(name: 'sidebarRight'): DshSidebarRightLike | undefined
    get(name: 'layout'): Layout | undefined
    get(name: 'uiSession'): SessionUI | undefined
  }
  const getNavigation = () => services.get('pluginNavigation')
  const currentSession = () => services.get('uiSession')?.adapter?.current?.getSnapshot()?.key
  const StudioFrame = createStudioFrameComponent(
    () => services.get('sidebarRight'), false, getNavigation, currentSession,
  )
  const MainFrame = createStudioFrameComponent(() => undefined, true, getNavigation, currentSession)

  // The panel list selects a global main panel. Restore the current conversation
  // before asking Harness to open its single-instance Studio tab.
  let standalone = false
  let navigation = 0
  function MainEntry(): React.ReactElement | null {
    const layout = services.get('layout')
    const right = services.get('sidebarRight')
    const id = currentSession()
    const redirect = !standalone && id && layout?.selectPanel && layout.panelInfo && right?.openTab
    React.useLayoutEffect(() => {
      if (!redirect || !layout || !right || layout.panelInfo.getSnapshot().activePanelId !== TAB_ID) return
      const request = ++navigation
      layout.selectPanel(null)
      const open = (attempt: number) => {
        if (request !== navigation || layout.panelInfo.getSnapshot().activePanelId !== null || currentSession() !== id) return
        try {
          if (!right.mounted || right.mounted.getSnapshot() === id) {
            const target = right.commandTarget?.(null)
            if (target && right.openTabFromTarget) right.openTabFromTarget(TAB_KIND, target)
            else right.openTab!(TAB_KIND)
            return
          }
          if (attempt < 3) { requestAnimationFrame(() => open(attempt + 1)); return }
        } catch {
          // Some older hosts expose the controller without a usable session surface.
        }
        standalone = true
        layout.selectPanel(TAB_ID)
      }
      open(0)
    }, [redirect, layout, right, id])
    React.useEffect(() => {
      if (!redirect) return () => { standalone = false }
    }, [redirect])
    return redirect ? null : React.createElement(MainFrame, { sessionId: id })
  }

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
            title: () => 'LYRouter Studio',
            description: () => 'AI 生图、改图与视频创作',
          },
        ],
      }),
    )
  }

  if (slots && typeof slots.register === 'function') {
    if (typeof slots.inject === 'function') {
      ctx.effect(() => slots.inject('main', () => {
        const disposeMain = slots.register({ name: 'main', key: TAB_ID }, MainEntry)
        const disposeEntry = slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: TAB_ID, order: 20, label: () => 'LYRouter Studio' }, StudioIcon))
        return () => { navigation++; disposeEntry(); disposeMain() }
      }))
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
