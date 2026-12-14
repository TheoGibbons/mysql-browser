import { useEffect } from 'react'
import { connectionPreferences } from '@shared/types'
import { useAppStore } from './store'
import { ContextMenuProvider, useContextMenu } from './components/ui/ContextMenu'
import { HomePage } from './components/HomePage'
import { ConnectionView } from './components/ConnectionView'
import { BrowserNotice } from './components/BrowserNotice'
import { UpdateChip } from './components/UpdateChip'
import { HomeIcon } from './components/ui/Icons'
import { isValidHex, tint } from './lib/color'

/**
 * Autosaves one connection tab's query tabs at its connection's own interval.
 * Lives here rather than in ConnectionView, which is only mounted while its tab
 * is the active one. An interval of 0 means "only save on close".
 */
function AutosaveTimer({ sessionId, seconds }: { sessionId: string; seconds: number }): null {
  const flushAutosave = useAppStore((s) => s.flushAutosave)
  useEffect(() => {
    if (seconds <= 0) return
    const timer = window.setInterval(() => void flushAutosave(sessionId), Math.max(2, seconds) * 1000)
    return () => window.clearInterval(timer)
  }, [sessionId, seconds, flushAutosave])
  return null
}

function Shell(): JSX.Element {
  const ready = useAppStore((s) => s.ready)
  const init = useAppStore((s) => s.init)
  const connTabs = useAppStore((s) => s.connTabs)
  const activeSessionId = useAppStore((s) => s.activeSessionId)
  const setActiveSession = useAppStore((s) => s.setActiveSession)
  const closeConnTab = useAppStore((s) => s.closeConnTab)
  const flushAutosave = useAppStore((s) => s.flushAutosave)
  const menu = useContextMenu()

  useEffect(() => {
    void init()
  }, [init])

  // Last-chance save when the window goes away.
  useEffect(() => {
    const onUnload = (): void => {
      void flushAutosave()
    }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [flushAutosave])

  const active = connTabs.find((t) => t.sessionId === activeSessionId) ?? null

  if (!ready) {
    return <div className="placeholder-tab">Loading…</div>
  }

  return (
    <div className="app">
      <div className="conn-tabbar">
        <div
          className={`conn-tab home-tab${activeSessionId === null ? ' active' : ''}`}
          onClick={() => setActiveSession(null)}
          title="Connections"
        >
          <HomeIcon />
        </div>

        {connTabs.map((tab) => {
          const colored = isValidHex(tab.config.color)
          const tabStyle = colored
            ? {
                background:
                  tab.sessionId === activeSessionId ? tint(tab.config.color!, 0.16) : tint(tab.config.color!, 0.08)
              }
            : undefined
          return (
          <div
            key={tab.sessionId}
            className={`conn-tab${tab.sessionId === activeSessionId ? ' active' : ''}`}
            style={tabStyle}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                void closeConnTab(tab.sessionId)
                return
              }
              if (e.button === 0) setActiveSession(tab.sessionId)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              menu.show(e, [
                { label: 'Close', onSelect: () => void closeConnTab(tab.sessionId) },
                {
                  label: 'Close Others',
                  onSelect: () => {
                    for (const other of connTabs) {
                      if (other.sessionId !== tab.sessionId) void closeConnTab(other.sessionId)
                    }
                  },
                  disabled: connTabs.length < 2
                },
                { separator: true },
                {
                  label: 'Reconnect',
                  onSelect: () => void useAppStore.getState().reconnect(tab.sessionId)
                }
              ])
            }}
            title={`${tab.name} — ${tab.config.host}:${tab.config.port}`}
          >
            <span className={`status-dot ${tab.status}`} />
            <span className="label">{tab.name}</span>
            <span
              className="tab-close"
              onMouseDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
              }}
              onClick={(e) => {
                e.stopPropagation()
                void closeConnTab(tab.sessionId)
              }}
            >
              ×
            </span>
          </div>
          )
        })}
      </div>

      {connTabs.map((tab) => (
        <AutosaveTimer
          key={tab.sessionId}
          sessionId={tab.sessionId}
          seconds={connectionPreferences(tab.config).autoSaveIntervalSec}
        />
      ))}
      {active ? <ConnectionView key={active.sessionId} conn={active} /> : <HomePage />}
      <UpdateChip />
    </div>
  )
}

export function App(): JSX.Element {
  // The Electron preload exposes `window.api` before any renderer code runs, so
  // its absence means we're in a plain browser. Render a notice instead of
  // mounting Shell (whose effects would fail without the IPC bridge).
  if (typeof window === 'undefined' || !window.api) {
    return <BrowserNotice />
  }
  return (
    <ContextMenuProvider>
      <Shell />
    </ContextMenuProvider>
  )
}
