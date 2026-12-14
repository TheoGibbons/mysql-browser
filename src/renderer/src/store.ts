import { create } from 'zustand'
import {
  DEFAULT_LAYOUT,
  DEFAULT_TOOL_SETTINGS,
  type ConnectionConfig,
  type ConnectionGroup,
  type HistoryEntry,
  type QueryTabState,
  type ResultSet,
  type SchemaInfo,
  type SessionLayout,
  type SessionStatus,
  type TabKind,
  type TableSize,
  type ToolRunEvent,
  type ToolSettings
} from '@shared/types'
import { guessTableName, splitStatements } from '@shared/sql'
import { defaultTransferState } from '@shared/transfer'
import { newId } from './lib/ids'
import { emptyGridState, type GridState } from './lib/grid'
import {
  ANNOTATE_ROW_LIMIT,
  annotatableStatements,
  annotateBlocker,
  formatError,
  formatResult,
  formatStopped,
  insertionPoint,
  stripAnnotations
} from './lib/annotate'

/** One open connection tab. Several may point at the same saved connection. */
export interface ConnTab {
  sessionId: string
  connectionId: string
  name: string
  config: ConnectionConfig
  status: SessionStatus
  statusMessage?: string
  serverVersion?: string
  /** Only the first tab for a connection owns its saved tabs and schema cache. */
  isPrimary: boolean

  schemas: SchemaInfo[]
  schemasFetchedAt: number
  schemasLoading: boolean
  /** `schema.table` -> column names, for code completion and copy templates. */
  columnsCache: Record<string, string[]>
  /**
   * schema -> table -> size, filled one schema at a time as the export list
   * opens it. Never saved: sizes go stale, and refreshing the schemas clears it.
   */
  tableSizes: Record<string, Record<string, TableSize>>
  expanded: Record<string, boolean>
  activeSchema: string | null
  /** Selected object keys in the schema tree. */
  selectedNodes: string[]
  /** End point used when extending the schema-tree selection with Shift. */
  selectionAnchor: string | null
  filter: string
  /** Lists the server's own schemas in the tree. Off by default, saved per connection. */
  showSystemSchemas: boolean

  /**
   * Postgres: the database this tab is in, or — until it connects — the one
   * its cached schemas came from. Once connected, `config.database` holds the
   * same name, so a reconnect never moves the tab to another database.
   */
  database: string
  /** Postgres: databases the login may open, for the picker above the tree. */
  databases: string[]
  /** The database a switch is on its way to, while it runs. */
  switchingTo: string | null

  tabs: QueryTabState[]
  activeTabId: string | null
  running: Record<string, boolean>
  /** Tabs part-way through Run and annotate: their editors are locked meanwhile. */
  annotating: Record<string, { done: number; total: number }>

  history: HistoryEntry[]
  historySeq: number

  layout: SessionLayout
}

/** Why a tab cannot switch database right now, or null when it can. */
export function databaseSwitchBlocker(tab: ConnTab): string | null {
  if (tab.switchingTo) return `Switching to ${tab.switchingTo}…`
  if (tab.status !== 'connected') return 'Connect to switch database.'
  if (Object.keys(tab.running).length > 0) {
    return 'Switching database reconnects every query tab. Wait for running queries to finish, or stop them.'
  }
  return null
}

/**
 * The tab, moved to `database`. Nothing it knew about another database —
 * schemas, columns, what was expanded or selected — applies to this one.
 */
function inDatabase(tab: ConnTab, database: string): ConnTab {
  const config = { ...tab.config, database }
  if (tab.database === database) return { ...tab, config }
  return {
    ...tab,
    database,
    config,
    schemas: [],
    schemasFetchedAt: 0,
    columnsCache: {},
    tableSizes: {},
    expanded: {},
    activeSchema: tab.config.defaultSchema || null,
    selectedNodes: [],
    selectionAnchor: null
  }
}

interface AppState {
  connections: ConnectionConfig[]
  /** Home-screen groups, in display order. */
  groups: ConnectionGroup[]
  /** Dump tool paths and last-used directories, remembered as they are used. */
  toolSettings: ToolSettings
  connTabs: ConnTab[]
  /** `null` means the Home tab is showing. */
  activeSessionId: string | null
  ready: boolean
  /** `sessionId:tabId` entries awaiting an autosave write. */
  dirtyTabs: Record<string, true>

  init(): Promise<void>
  setConnections(connections: ConnectionConfig[]): void
  setGroups(groups: ConnectionGroup[]): void
  /** Remembers a tool path or directory for the next tab that opens. */
  setToolSettings(patch: Partial<ToolSettings>): Promise<void>

  openConnection(config: ConnectionConfig, connect: boolean): Promise<string>
  closeConnTab(sessionId: string): Promise<void>
  setActiveSession(sessionId: string | null): void
  reconnect(sessionId: string): Promise<boolean>
  applyStatus(sessionId: string, status: SessionStatus, message?: string, serverVersion?: string): void

  refreshSchemas(sessionId: string, force?: boolean): Promise<void>
  refreshDatabases(sessionId: string): Promise<void>
  /**
   * Moves a Postgres tab to another database: checks it will open, reconnects
   * the session to it and remembers it as the connection's database.
   */
  switchDatabase(sessionId: string, database: string): Promise<void>
  loadSchemaColumns(sessionId: string, schema: string): Promise<void>
  loadTableSizes(sessionId: string, schema: string): Promise<void>
  toggleExpanded(sessionId: string, key: string): void
  setSchemaFilter(sessionId: string, filter: string): void
  setSelectedNodes(sessionId: string, keys: string[], anchor?: string | null): void
  setActiveSchema(sessionId: string, schema: string | null): void
  setShowSystemSchemas(sessionId: string, show: boolean): void

  newTab(sessionId: string, options?: NewTabOptions): string
  closeTab(sessionId: string, tabId: string): void
  closeTabs(sessionId: string, tabIds: string[]): void
  setActiveTab(sessionId: string, tabId: string): void
  updateTab(sessionId: string, tabId: string, patch: Partial<QueryTabState>): void

  runQuery(sessionId: string, tabId: string, sql: string, options?: RunOptions): Promise<void>
  /**
   * Runs each statement of a read-only script in turn and writes its result
   * underneath it, in the tab's own text. See `lib/annotate`.
   */
  annotateScript(sessionId: string, tabId: string, sql: string): Promise<void>
  cancelQuery(sessionId: string, tabId: string): Promise<void>

  pushHistory(sessionId: string, entry: Omit<HistoryEntry, 'id' | 'seq'>): string
  updateHistory(sessionId: string, id: string, patch: Partial<HistoryEntry>): void

  setLayout(sessionId: string, patch: Partial<SessionLayout>): void
  markDirty(sessionId: string, tabId: string): void
  /** Saves the tabs edited since the last save: one connection tab's, or with no argument every one's. */
  flushAutosave(sessionId?: string): Promise<void>
  persistMeta(sessionId: string): Promise<void>
}

export interface NewTabOptions {
  title?: string
  sql?: string
  kind?: TabKind
  designer?: QueryTabState['designer']
  /** Run the SQL as soon as the tab opens. Only ever set for read-only SQL. */
  run?: boolean
  activate?: boolean
}

export interface RunOptions {
  /** Wraps each statement in EXPLAIN. */
  explain?: boolean
  /** Label shown in the history view instead of the raw SQL. */
  label?: string
}

function makeTab(options: NewTabOptions, index: number): QueryTabState {
  const sql = options.sql ?? ''
  const guessed = options.title ?? (sql ? guessTableName(sql) : null)
  return {
    id: newId('tab'),
    kind: options.kind ?? 'query',
    title: guessed || `Query ${index + 1}`,
    autoTitle: !options.title,
    sql,
    result: null,
    resultStatement: '',
    failure: null,
    designer: options.designer ?? null,
    cursorLine: 1,
    updatedAt: Date.now()
  }
}

/**
 * `sessionId:tabId` keys whose Run and annotate was asked to stop. Cancelling
 * only kills the statement on the server, so the loop checks here before
 * starting the next one.
 */
const annotateStops = new Set<string>()

/** `sessionId schema` keys whose column fetch is already in flight. */
const columnsInflight = new Set<string>()

/** The same, for table sizes. */
const sizesInflight = new Set<string>()

/**
 * Whether the IPC event handlers are already attached. They belong to the
 * window, not to a React tree: `ipcRenderer.on` accumulates listeners, and
 * StrictMode deliberately runs mount effects twice in development, so a second
 * `init()` would append every line of a tool's output to the log twice.
 */
let listening = false

export const useAppStore = create<AppState>((set, get) => {
  /** Applies `fn` to one connection tab and returns the new state. */
  const patchConn = (sessionId: string, fn: (tab: ConnTab) => ConnTab): void => {
    set((state) => ({
      connTabs: state.connTabs.map((t) => (t.sessionId === sessionId ? fn(t) : t))
    }))
  }

  const conn = (sessionId: string): ConnTab | undefined =>
    get().connTabs.find((t) => t.sessionId === sessionId)

  /**
   * Pins a Postgres tab to the database its session opened — which the driver
   * picks itself when none is configured — so later reconnects land there too.
   */
  const adoptDatabase = (sessionId: string, database: string | undefined): void => {
    if (database) patchConn(sessionId, (t) => inDatabase(t, database))
  }

  /**
   * The session can be left disconnected by a dropped socket the worker could
   * not repair on its own. Reopen it before a run rather than making the user
   * hunt for the Reconnect button, and log `action` as failed if that fails.
   */
  const ensureConnected = async (sessionId: string, action: string): Promise<boolean> => {
    if (conn(sessionId)?.status === 'connected') return true
    if (await get().reconnect(sessionId)) return true
    get().pushHistory(sessionId, {
      status: 'error',
      startedAt: Date.now(),
      action,
      message: 'Not connected. Use Reconnect to open the connection.',
      durationMs: null,
      fetchMs: null
    })
    return false
  }

  return {
    connections: [],
    groups: [],
    toolSettings: DEFAULT_TOOL_SETTINGS,
    connTabs: [],
    activeSessionId: null,
    ready: false,
    dirtyTabs: {},

    async init() {
      // The IPC bridge only exists in the Electron shell; bail out cleanly when
      // the page is loaded in a plain browser (App renders a notice instead).
      if (typeof window === 'undefined' || !window.api) return

      const [connections, groups, toolSettings] = await Promise.all([
        window.api.connections.list(),
        window.api.groups.list(),
        window.api.tools.get()
      ])
      set({ connections, groups, toolSettings, ready: true })

      if (listening) return
      listening = true
      window.api.session.onStatus((event) => {
        get().applyStatus(event.sessionId, event.status, event.message, event.serverVersion)
      })
      window.api.tools.onEvent((event) => useTransferStore.getState().apply(event))
    },

    setConnections(connections) {
      // Keep open tabs pointing at the latest config after an edit — except that
      // each stays in the database it is in. Only an edit to the saved database
      // moves a tab, and then on its next reconnect.
      set((state) => {
        const before = new Map(state.connections.map((c) => [c.id, c.database ?? '']))
        return {
          connections,
          connTabs: state.connTabs.map((tab) => {
            const config = connections.find((c) => c.id === tab.connectionId)
            if (!config) return tab
            const moved = before.get(config.id) !== (config.database ?? '')
            return {
              ...tab,
              name: config.name,
              config: moved ? config : { ...config, database: tab.config.database },
              database:
                moved && tab.status !== 'connected'
                  ? config.database?.trim() || tab.database
                  : tab.database
            }
          })
        }
      })
    },

    setGroups(groups) {
      set({ groups })
    },

    async setToolSettings(patch) {
      set({ toolSettings: { ...get().toolSettings, ...patch } })
      const saved = await window.api.tools.set(patch)
      set({ toolSettings: saved })
    },

    async openConnection(config, shouldConnect) {
      const sessionId = newId('sess')
      const isPrimary = !get().connTabs.some((t) => t.connectionId === config.id)

      const tab: ConnTab = {
        sessionId,
        connectionId: config.id,
        name: config.name,
        config,
        status: 'offline',
        isPrimary,
        schemas: [],
        schemasFetchedAt: 0,
        schemasLoading: false,
        columnsCache: {},
        tableSizes: {},
        expanded: {},
        activeSchema: config.defaultSchema || null,
        selectedNodes: [],
        selectionAnchor: null,
        filter: '',
        showSystemSchemas: false,
        database: config.engine === 'postgres' ? (config.database?.trim() ?? '') : '',
        databases: [],
        switchingTo: null,
        tabs: [],
        activeTabId: null,
        running: {},
        annotating: {},
        history: [],
        historySeq: 0,
        layout: { ...DEFAULT_LAYOUT }
      }

      set((state) => ({ connTabs: [...state.connTabs, tab], activeSessionId: sessionId }))

      // Restore cached schemas and saved tabs first so the tab is usable offline.
      if (isPrimary) {
        try {
          const [meta, tabs] = await Promise.all([
            window.api.storage.getMeta(config.id),
            window.api.storage.loadTabs(config.id)
          ])
          patchConn(sessionId, (t) => ({
            ...t,
            schemas: meta.schemas,
            schemasFetchedAt: meta.schemasFetchedAt,
            expanded: Object.fromEntries(meta.expandedSchemas.map((k) => [k, true])),
            // A stored null means "nothing chosen", which falls back to the
            // connection's default schema rather than to no schema at all.
            activeSchema: meta.activeSchema ?? t.activeSchema,
            showSystemSchemas: meta.showSystemSchemas,
            // Names the database the cached schemas belong to, which can differ
            // from the configured one when another tab last switched.
            database: meta.database || t.database,
            // Completed rather than taken as-is: a session file written by an
            // older version is missing whatever has been added since, and a
            // missing pane size is an unset CSS height, not a default one.
            layout: {
              ...DEFAULT_LAYOUT,
              ...meta.layout,
              historyColumns: { ...DEFAULT_LAYOUT.historyColumns, ...meta.layout?.historyColumns }
            },
            tabs,
            activeTabId:
              meta.activeTabId && tabs.some((x) => x.id === meta.activeTabId)
                ? meta.activeTabId
                : (tabs[0]?.id ?? null)
          }))
        } catch (err) {
          console.error('Failed to restore session state', err)
        }
      }

      // Always leave the user with at least one tab to type in.
      if (conn(sessionId)?.tabs.length === 0) {
        get().newTab(sessionId)
      }

      await window.api.session.open(sessionId, config)

      if (shouldConnect) {
        try {
          const result = await window.api.session.connect(sessionId)
          adoptDatabase(sessionId, result.database)
          await get().refreshSchemas(sessionId, true)
        } catch (err) {
          patchConn(sessionId, (t) => ({
            ...t,
            status: 'error',
            statusMessage: (err as Error).message
          }))
          get().pushHistory(sessionId, {
            status: 'error',
            startedAt: Date.now(),
            action: 'Connect',
            message: (err as Error).message,
            durationMs: null,
            fetchMs: null
          })
        }
      }

      return sessionId
    },

    async closeConnTab(sessionId) {
      const tab = conn(sessionId)
      if (!tab) return
      // The editor hands its text over 300 ms after the last keystroke, or at
      // once when it loses focus. The tab's close button keeps focus where it
      // is, so let go of it here, or text typed just before closing is lost.
      // Only the active connection has an editor mounted.
      if (sessionId === get().activeSessionId && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      // Otherwise edits made since the last autosave are lost, and with an
      // interval of 0 ("only save on close") nothing would be saved at all.
      await get().flushAutosave(sessionId)
      await get().persistMeta(sessionId)
      await window.api.session.close(sessionId).catch(() => undefined)

      set((state) => {
        const remaining = state.connTabs.filter((t) => t.sessionId !== sessionId)
        // If another tab for the same connection is still open, promote it.
        const promoted = tab.isPrimary
          ? remaining.map((t) =>
              t.connectionId === tab.connectionId && !t.isPrimary ? { ...t, isPrimary: true } : t
            )
          : remaining
        const wasActive = state.activeSessionId === sessionId
        return {
          connTabs: promoted,
          activeSessionId: wasActive ? (promoted[promoted.length - 1]?.sessionId ?? null) : state.activeSessionId
        }
      })
    },

    setActiveSession(sessionId) {
      set({ activeSessionId: sessionId })
    },

    async reconnect(sessionId) {
      const tab = conn(sessionId)
      if (!tab) return false
      const started = Date.now()
      const historyId = get().pushHistory(sessionId, {
        status: 'running',
        startedAt: started,
        action: 'Reconnect',
        message: 'Reconnecting…',
        durationMs: null,
        fetchMs: null
      })
      try {
        const result = await window.api.session.reconnect(sessionId, tab.config)
        adoptDatabase(sessionId, result.database)
        get().updateHistory(sessionId, historyId, {
          status: 'ok',
          message: 'Connected',
          durationMs: Date.now() - started
        })
        await get().refreshSchemas(sessionId, true)
        return true
      } catch (err) {
        get().updateHistory(sessionId, historyId, {
          status: 'error',
          message: (err as Error).message,
          durationMs: Date.now() - started
        })
        return false
      }
    },

    applyStatus(sessionId, status, message, serverVersion) {
      patchConn(sessionId, (t) => ({
        ...t,
        status,
        statusMessage: message ?? (status === 'connected' ? undefined : t.statusMessage),
        serverVersion: serverVersion ?? t.serverVersion
      }))
    },

    async refreshSchemas(sessionId, force = false) {
      const tab = conn(sessionId)
      if (!tab) return
      // A forced refresh is a connect, a reconnect or the refresh button — each
      // a moment the list of databases may have changed too.
      if (force) void get().refreshDatabases(sessionId)
      if (tab.schemasLoading) return
      if (!force && tab.schemas.length > 0) return

      patchConn(sessionId, (t) => ({ ...t, schemasLoading: true }))
      try {
        const schemas = await window.api.session.schemas(sessionId)
        patchConn(sessionId, (t) => ({
          ...t,
          schemas,
          schemasFetchedAt: Date.now(),
          schemasLoading: false,
          tableSizes: {}
        }))
        void get().persistMeta(sessionId)
      } catch (err) {
        patchConn(sessionId, (t) => ({ ...t, schemasLoading: false }))
        get().pushHistory(sessionId, {
          status: 'error',
          startedAt: Date.now(),
          action: 'Load schemas',
          message: (err as Error).message,
          durationMs: null,
          fetchMs: null
        })
      }
    },

    async refreshDatabases(sessionId) {
      const tab = conn(sessionId)
      if (!tab || tab.config.engine !== 'postgres' || tab.status !== 'connected') return
      try {
        const databases = await window.api.session.databases(sessionId)
        patchConn(sessionId, (t) => ({ ...t, databases }))
      } catch {
        /* the picker still offers the database the tab is in */
      }
    },

    async switchDatabase(sessionId, database) {
      const tab = conn(sessionId)
      if (!tab || !database || database === tab.database || databaseSwitchBlocker(tab)) return

      const started = Date.now()
      const historyId = get().pushHistory(sessionId, {
        status: 'running',
        startedAt: started,
        action: 'Switch database',
        message: `Opening ${database}…`,
        durationMs: null,
        fetchMs: null
      })
      const fail = (err: unknown): void => {
        get().updateHistory(sessionId, historyId, {
          status: 'error',
          message: (err as Error).message,
          durationMs: Date.now() - started
        })
      }
      patchConn(sessionId, (t) => ({ ...t, switchingTo: database }))

      // Proves the database takes this login before the session's connections
      // are thrown away for it: pg_hba.conf, and poolers that route by database
      // name, can refuse one the server lists.
      try {
        await window.api.session.probeDatabase(sessionId, database)
      } catch (err) {
        patchConn(sessionId, (t) => ({ ...t, switchingTo: null }))
        fail(err)
        return
      }

      patchConn(sessionId, (t) => inDatabase(t, database))
      const moved = conn(sessionId)
      if (!moved) return
      try {
        const result = await window.api.session.reconnect(sessionId, moved.config)
        adoptDatabase(sessionId, result.database)
        get().updateHistory(sessionId, historyId, {
          status: 'ok',
          message: `Connected to ${database}`,
          durationMs: Date.now() - started
        })
      } catch (err) {
        // The tab stays pinned to the new database, so Reconnect retries it.
        fail(err)
        return
      } finally {
        patchConn(sessionId, (t) => ({ ...t, switchingTo: null }))
      }

      await get().refreshSchemas(sessionId, true)

      // Remembered for the next time the connection opens. Other tabs on the
      // same connection stay in the database they are in.
      try {
        const saved = await window.api.connections.setDatabase(tab.connectionId, database)
        set((state) => ({
          connections: saved,
          connTabs: state.connTabs.map((t) => {
            const config = saved.find((c) => c.id === t.connectionId)
            return config && t.connectionId === tab.connectionId
              ? { ...t, config: { ...config, database: t.config.database } }
              : t
          })
        }))
      } catch (err) {
        console.error('Failed to remember the database', err)
      }
    },

    async loadSchemaColumns(sessionId, schema) {
      const tab = conn(sessionId)
      if (!tab || tab.status !== 'connected') return
      // Cached already if any table from this schema is present.
      if (Object.keys(tab.columnsCache).some((k) => k.startsWith(`${schema}.`))) return
      // Completion asks on every keystroke, so collapse concurrent requests.
      const inflightKey = `${sessionId}\u0000${schema}`
      if (columnsInflight.has(inflightKey)) return
      columnsInflight.add(inflightKey)
      try {
        const columns = await window.api.session.schemaColumns(sessionId, schema)
        patchConn(sessionId, (t) => {
          const next = { ...t.columnsCache }
          for (const [table, names] of Object.entries(columns)) next[`${schema}.${table}`] = names
          return { ...t, columnsCache: next }
        })
      } catch {
        /* completion is best-effort */
      } finally {
        columnsInflight.delete(inflightKey)
      }
    },

    async loadTableSizes(sessionId, schema) {
      const tab = conn(sessionId)
      if (!tab || tab.status !== 'connected' || tab.tableSizes[schema]) return
      const inflightKey = `${sessionId}\u0000${schema}`
      if (sizesInflight.has(inflightKey)) return
      sizesInflight.add(inflightKey)
      const { database } = tab
      let sizes: Record<string, TableSize> = {}
      try {
        sizes = await window.api.session.tableSizes(sessionId, schema)
      } catch {
        // Sizes are a nicety. The empty entry stops the list asking again on
        // every render; refreshing the schemas clears it for another try.
      } finally {
        sizesInflight.delete(inflightKey)
      }
      // A Postgres tab that switched database meanwhile may have a schema of
      // the same name, and these sizes are not its.
      patchConn(sessionId, (t) =>
        t.database === database ? { ...t, tableSizes: { ...t.tableSizes, [schema]: sizes } } : t
      )
    },

    toggleExpanded(sessionId, key) {
      patchConn(sessionId, (t) => ({
        ...t,
        expanded: { ...t.expanded, [key]: !t.expanded[key] }
      }))
      void get().persistMeta(sessionId)
    },

    setSchemaFilter(sessionId, filter) {
      patchConn(sessionId, (t) => ({ ...t, filter }))
    },

    setSelectedNodes(sessionId, keys, anchor) {
      patchConn(sessionId, (t) => ({
        ...t,
        selectedNodes: keys,
        selectionAnchor: anchor === undefined ? t.selectionAnchor : anchor
      }))
    },

    setActiveSchema(sessionId, schema) {
      patchConn(sessionId, (t) => ({ ...t, activeSchema: schema }))
      void get().persistMeta(sessionId)
    },

    setShowSystemSchemas(sessionId, show) {
      patchConn(sessionId, (t) => ({ ...t, showSystemSchemas: show }))
      void get().persistMeta(sessionId)
    },

    newTab(sessionId, options = {}) {
      const tab = conn(sessionId)
      if (!tab) return ''
      const created = makeTab(options, tab.tabs.length)

      if (created.kind === 'export' || created.kind === 'import') {
        created.transfer = defaultTransferState({
          kind: created.kind,
          config: tab.config,
          settings: get().toolSettings,
          activeSchema: tab.activeSchema,
          schemas: tab.schemas
        })
      }

      patchConn(sessionId, (t) => ({
        ...t,
        tabs: [...t.tabs, created],
        activeTabId: options.activate === false ? t.activeTabId : created.id
      }))
      get().markDirty(sessionId, created.id)
      void get().persistMeta(sessionId)

      if (options.run && created.sql.trim()) {
        void get().runQuery(sessionId, created.id, created.sql)
      }
      return created.id
    },

    closeTab(sessionId, tabId) {
      get().closeTabs(sessionId, [tabId])
    },

    closeTabs(sessionId, tabIds) {
      const tab = conn(sessionId)
      if (!tab) return
      const remove = new Set(tabIds)

      patchConn(sessionId, (t) => {
        const tabs = t.tabs.filter((x) => !remove.has(x.id))
        let activeTabId = t.activeTabId
        if (activeTabId && remove.has(activeTabId)) {
          const index = t.tabs.findIndex((x) => x.id === activeTabId)
          const next = tabs[Math.min(index, tabs.length - 1)]
          activeTabId = next?.id ?? null
        }
        const running = { ...t.running }
        const annotating = { ...t.annotating }
        for (const id of remove) {
          delete running[id]
          delete annotating[id]
        }
        return { ...t, tabs, activeTabId, running, annotating }
      })

      if (tab.isPrimary) {
        for (const id of tabIds) void window.api.storage.deleteTab(tab.connectionId, id)
      }
      // A finished transfer log goes with its tab. One still running is left
      // alone: it keeps going, and its history entry still needs the result.
      for (const id of tabIds) {
        const key = runKey(sessionId, id)
        const run = useTransferStore.getState().runs[key]
        if (run && run.status !== 'running') useTransferStore.getState().clear(key)
      }
      set((state) => {
        const dirty = { ...state.dirtyTabs }
        for (const id of tabIds) delete dirty[`${sessionId}:${id}`]
        return { dirtyTabs: dirty }
      })

      // Never leave a connection with zero tabs.
      if (conn(sessionId)?.tabs.length === 0) get().newTab(sessionId)
      void get().persistMeta(sessionId)
    },

    setActiveTab(sessionId, tabId) {
      patchConn(sessionId, (t) => ({ ...t, activeTabId: tabId }))
      void get().persistMeta(sessionId)
    },

    updateTab(sessionId, tabId, patch) {
      patchConn(sessionId, (t) => ({
        ...t,
        tabs: t.tabs.map((x) => (x.id === tabId ? { ...x, ...patch, updatedAt: Date.now() } : x))
      }))
      get().markDirty(sessionId, tabId)
    },

    async runQuery(sessionId, tabId, sql, options = {}) {
      const tab = conn(sessionId)
      if (!tab) return
      const trimmed = sql.trim()
      if (!trimmed) return

      if (tab.running[tabId]) return
      if (!(await ensureConnected(sessionId, trimmed))) return

      const statements = splitStatements(trimmed, tab.config.engine)
      const toRun = options.explain
        ? statements.map((s) => `EXPLAIN ${s.text}`).join(';\n') + ';'
        : trimmed

      patchConn(sessionId, (t) => ({ ...t, running: { ...t.running, [tabId]: true } }))

      const started = Date.now()
      const label = options.label ?? (options.explain ? `EXPLAIN ${statements[0]?.text ?? ''}` : trimmed)
      const historyId = get().pushHistory(sessionId, {
        status: 'running',
        startedAt: started,
        action: label,
        message: 'Running…',
        durationMs: null,
        fetchMs: null
      })

      try {
        const outcome = await window.api.session.query(sessionId, tabId, toRun)
        // Show the last statement that produced a grid; otherwise the last one.
        const withRows = [...outcome.results].reverse().find((r) => r.columns.length > 0)
        const chosen = withRows ?? outcome.results[outcome.results.length - 1]
        const chosenIndex = outcome.results.indexOf(chosen)

        const totalDuration = outcome.results.reduce((sum, r) => sum + r.durationMs, 0)
        const totalFetch = outcome.results.reduce((sum, r) => sum + r.fetchMs, 0)

        get().updateHistory(sessionId, historyId, {
          status: 'ok',
          message:
            outcome.results.length > 1
              ? `${outcome.results.length} statements, ${chosen?.message ?? ''}`
              : (chosen?.message ?? 'OK'),
          durationMs: totalDuration,
          fetchMs: totalFetch
        })

        const current = conn(sessionId)?.tabs.find((t) => t.id === tabId)
        const nextTitle =
          current?.autoTitle && !options.explain
            ? (guessTableName(statements[0]?.text ?? '') ?? current.title)
            : current?.title

        get().updateTab(sessionId, tabId, {
          result: chosen ?? null,
          resultStatement: outcome.statements[chosenIndex] ?? trimmed,
          failure: null,
          title: nextTitle
        })
      } catch (err) {
        get().updateHistory(sessionId, historyId, {
          status: 'error',
          message: (err as Error).message,
          durationMs: Date.now() - started,
          fetchMs: 0
        })
        // The server usually names the statement and the character it objected
        // to; keep both so the editor can mark the spot rather than guess at it.
        const failed = err as Error & { statement?: string; position?: number }
        get().updateTab(sessionId, tabId, {
          result: null,
          resultStatement: failed.message,
          failure: failed.statement
            ? {
                statement: failed.statement,
                position: failed.position ?? null,
                message: failed.message
              }
            : null
        })
      } finally {
        patchConn(sessionId, (t) => {
          const running = { ...t.running }
          delete running[tabId]
          return { ...t, running }
        })
      }
    },

    async annotateScript(sessionId, tabId, sql) {
      const tab = conn(sessionId)
      if (!tab || tab.running[tabId] || tab.annotating[tabId]) return
      const engine = tab.config.engine

      // Positions are worked out on the text without old results, and only
      // move as this run writes new ones: the editor is locked meanwhile.
      const base = stripAnnotations(sql)
      const statements = annotatableStatements(base, engine)
      if (statements.length === 0) return
      const blocker = annotateBlocker(statements, engine)
      if (blocker) {
        // The button is disabled for this already; the editor's text can run
        // a moment ahead of the copy the button judged.
        get().pushHistory(sessionId, {
          status: 'error',
          startedAt: Date.now(),
          action: 'Run and annotate',
          message: `Statement ${blocker.statement} of ${blocker.statements} starts with “${blocker.opening}”; only read-only scripts can be annotated.`,
          durationMs: null,
          fetchMs: null
        })
        return
      }

      const key = `${sessionId}:${tabId}`
      const points = statements.map((statement) => insertionPoint(base, statement, engine))
      const total = statements.length
      annotateStops.delete(key)
      // Locked before anything is awaited, and handed the text the run started
      // from: a locked editor follows the tab's text, so it must be this.
      patchConn(sessionId, (t) => ({
        ...t,
        running: { ...t.running, [tabId]: true },
        annotating: { ...t.annotating, [tabId]: { done: 0, total } }
      }))
      get().updateTab(sessionId, tabId, { sql })

      let text = base
      let shift = 0
      let shown: { result: ResultSet; statement: string } | null = null
      try {
        if (!(await ensureConnected(sessionId, 'Run and annotate'))) return
        get().updateTab(sessionId, tabId, { sql: base, failure: null })

        for (let i = 0; i < total; i++) {
          if (annotateStops.has(key)) break
          if (!conn(sessionId)?.tabs.some((t) => t.id === tabId)) break

          const statement = statements[i].text
          const started = Date.now()
          const historyId = get().pushHistory(sessionId, {
            status: 'running',
            startedAt: started,
            action: statement,
            message: 'Running…',
            durationMs: null,
            fetchMs: null
          })

          let block: string[]
          try {
            const outcome = await window.api.session.query(
              sessionId,
              tabId,
              statement,
              ANNOTATE_ROW_LIMIT
            )
            const result = outcome.results[0]
            block = formatResult(result)
            if (result.columns.length > 0) shown = { result, statement }
            get().updateHistory(sessionId, historyId, {
              status: 'ok',
              message: result.message,
              durationMs: result.durationMs,
              fetchMs: result.fetchMs
            })
          } catch (err) {
            const message = (err as Error).message
            block = annotateStops.has(key) ? formatStopped() : formatError(message)
            get().updateHistory(sessionId, historyId, {
              status: 'error',
              message,
              durationMs: Date.now() - started,
              fetchMs: 0
            })
          }

          const { at, before, after } = points[i]
          const insert = before + block.join('\n') + after
          text = text.slice(0, at + shift) + insert + text.slice(at + shift)
          shift += insert.length
          get().updateTab(sessionId, tabId, { sql: text })
          patchConn(sessionId, (t) => ({
            ...t,
            annotating: { ...t.annotating, [tabId]: { done: i + 1, total } }
          }))
        }

        get().updateTab(sessionId, tabId, {
          result: shown?.result ?? null,
          resultStatement: shown?.statement ?? ''
        })
      } finally {
        annotateStops.delete(key)
        patchConn(sessionId, (t) => {
          const running = { ...t.running }
          const annotating = { ...t.annotating }
          delete running[tabId]
          delete annotating[tabId]
          return { ...t, running, annotating }
        })
      }
    },

    async cancelQuery(sessionId, tabId) {
      if (conn(sessionId)?.annotating[tabId]) annotateStops.add(`${sessionId}:${tabId}`)
      try {
        await window.api.session.cancel(sessionId, tabId)
      } catch (err) {
        console.error('Cancel failed', err)
      }
    },

    pushHistory(sessionId, entry) {
      const id = newId('h')
      patchConn(sessionId, (t) => ({
        ...t,
        historySeq: t.historySeq + 1,
        // Cap the log so a long session cannot grow without bound.
        history: [...t.history, { ...entry, id, seq: t.historySeq + 1 }].slice(-500)
      }))
      return id
    },

    updateHistory(sessionId, id, patch) {
      patchConn(sessionId, (t) => ({
        ...t,
        history: t.history.map((h) => (h.id === id ? { ...h, ...patch } : h))
      }))
    },

    setLayout(sessionId, patch) {
      patchConn(sessionId, (t) => ({ ...t, layout: { ...t.layout, ...patch } }))
    },

    markDirty(sessionId, tabId) {
      set((state) => ({ dirtyTabs: { ...state.dirtyTabs, [`${sessionId}:${tabId}`]: true } }))
    },

    async flushAutosave(only) {
      const { dirtyTabs, connTabs } = get()
      const keys = Object.keys(dirtyTabs).filter(
        (key) => only === undefined || key.startsWith(`${only}:`)
      )
      if (keys.length === 0) return
      set((state) => {
        const rest = { ...state.dirtyTabs }
        for (const key of keys) delete rest[key]
        return { dirtyTabs: rest }
      })

      await Promise.all(
        keys.map(async (key) => {
          const [sessionId, tabId] = key.split(':')
          const connection = connTabs.find((t) => t.sessionId === sessionId)
          if (!connection || !connection.isPrimary) return
          const tab = connection.tabs.find((t) => t.id === tabId)
          if (!tab) return
          try {
            await window.api.storage.saveTab(connection.connectionId, tab)
          } catch (err) {
            console.error('Autosave failed', err)
          }
        })
      )
    },

    async persistMeta(sessionId) {
      const tab = conn(sessionId)
      if (!tab || !tab.isPrimary) return
      try {
        await window.api.storage.setMeta({
          connectionId: tab.connectionId,
          tabIds: tab.tabs.map((t) => t.id),
          activeTabId: tab.activeTabId,
          expandedSchemas: Object.keys(tab.expanded).filter((k) => tab.expanded[k]),
          activeSchema: tab.activeSchema,
          showSystemSchemas: tab.showSystemSchemas,
          schemas: tab.schemas,
          schemasFetchedAt: tab.schemasFetchedAt,
          database: tab.database || undefined,
          layout: tab.layout
        })
      } catch (err) {
        console.error('Failed to persist session meta', err)
      }
    }
  }
})

// ---------------------------------------------------------------------------
// Grid state lives in its own store so a 1000-row grid does not re-render on
// every unrelated app change.
// ---------------------------------------------------------------------------

interface GridStore {
  states: Record<string, GridState>
  get(key: string): GridState
  patch(key: string, patch: Partial<GridState>): void
  update(key: string, fn: (state: GridState) => GridState): void
  /** Clears edits and selection, keeping sort and widths unless `clearSort`. */
  reset(key: string, options?: { clearSort?: boolean }): void
  drop(key: string): void
}

export const gridKey = (sessionId: string, tabId: string): string => `${sessionId}:${tabId}`

export const useGridStore = create<GridStore>((set, get) => ({
  states: {},

  get(key) {
    return get().states[key] ?? emptyGridState()
  },

  patch(key, patch) {
    set((state) => ({
      states: { ...state.states, [key]: { ...(state.states[key] ?? emptyGridState()), ...patch } }
    }))
  },

  update(key, fn) {
    set((state) => ({
      states: { ...state.states, [key]: fn(state.states[key] ?? emptyGridState()) }
    }))
  },

  reset(key, options = {}) {
    set((state) => {
      const previous = state.states[key] ?? emptyGridState()
      // Keep view-only preferences (sort, widths) across a revert. A fresh run
      // drops the sort, which would otherwise override the query's ORDER BY.
      return {
        states: {
          ...state.states,
          [key]: {
            ...emptyGridState(),
            sort: options.clearSort ? null : previous.sort,
            columnWidths: previous.columnWidths
          }
        }
      }
    })
  },

  drop(key) {
    set((state) => {
      const next = { ...state.states }
      delete next[key]
      return { states: next }
    })
  }
}))

// ---------------------------------------------------------------------------
// Data Export / Data Import runs. Kept outside the tab state because a run is
// not worth saving to disk, and outside the component because switching tabs
// unmounts it while mysqldump keeps going.
// ---------------------------------------------------------------------------

export interface TransferChunk {
  stream: 'out' | 'err' | 'info'
  text: string
}

export interface TransferRun {
  status: 'running' | 'ok' | 'error' | 'cancelled'
  command: string
  /** File or directory the run writes, for the progress figure and Show in folder. */
  outputPath: string
  startedAt: number
  durationMs: number
  chunks: TransferChunk[]
  bytes: number
  /** Total the run is working through, when it is knowable (imports). */
  total: number | null
  exitCode: number | null
  /** History entry to update when the run ends. */
  historyId: string | null
}

/** Enough output to diagnose a failure without turning the log into a dump viewer. */
const MAX_CHUNKS = 2000

interface TransferStore {
  runs: Record<string, TransferRun>
  begin(runId: string, run: Omit<TransferRun, 'status' | 'chunks' | 'bytes' | 'total' | 'exitCode' | 'durationMs'>): void
  apply(event: ToolRunEvent): void
  clear(runId: string): void
}

export const runKey = (sessionId: string, tabId: string): string => `${sessionId}:${tabId}`

export const useTransferStore = create<TransferStore>((set, get) => ({
  runs: {},

  begin(runId, run) {
    set((state) => ({
      runs: {
        ...state.runs,
        [runId]: {
          ...run,
          status: 'running',
          chunks: [],
          bytes: 0,
          total: null,
          exitCode: null,
          durationMs: 0
        }
      }
    }))
  },

  apply(event) {
    const run = get().runs[event.runId]
    if (!run) return

    const patch = (next: Partial<TransferRun>): void =>
      set((state) => ({ runs: { ...state.runs, [event.runId]: { ...state.runs[event.runId], ...next } } }))

    if (event.type === 'output' || event.type === 'info') {
      const chunk: TransferChunk =
        event.type === 'info'
          ? { stream: 'info', text: `${event.text}\n` }
          : { stream: event.stream, text: event.text }
      patch({ chunks: [...run.chunks, chunk].slice(-MAX_CHUNKS) })
      return
    }

    if (event.type === 'progress') {
      patch({ bytes: event.bytes, total: event.total })
      return
    }

    const status = event.cancelled ? 'cancelled' : event.code === 0 ? 'ok' : 'error'
    patch({
      status,
      exitCode: event.code,
      durationMs: event.durationMs,
      bytes: event.bytes || run.bytes,
      total: null
    })

    if (run.historyId) {
      const [sessionId] = event.runId.split(':')
      useAppStore.getState().updateHistory(sessionId, run.historyId, {
        status: status === 'ok' ? 'ok' : 'error',
        message:
          status === 'ok'
            ? `${formatBytes(event.bytes)} · ${run.outputPath || 'done'}`
            : status === 'cancelled'
              ? 'Stopped'
              : (event.error ?? `Tool exited with code ${event.code ?? '?'}`),
        durationMs: event.durationMs,
        fetchMs: 0
      })
    }
  },

  clear(runId) {
    set((state) => {
      const next = { ...state.runs }
      delete next[runId]
      return { runs: next }
    })
  }
}))

/** `1.2 MB` — sizes here are file sizes, so powers of 1024. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
