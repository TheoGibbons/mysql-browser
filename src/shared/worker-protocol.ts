/** Message contract between the main process and a DB worker thread. */

import type {
  ConnectionConfig,
  Preferences,
  QueryOutcome,
  SchemaInfo,
  SessionStatus,
  StatementCheck,
  TableDefinition,
  TableSize
} from './types'

export interface WorkerInit {
  sessionId: string
  config: ConnectionConfig
  prefs: Preferences
}

export type WorkerRequest =
  | { id: number; type: 'connect' }
  | { id: number; type: 'disconnect' }
  | { id: number; type: 'test' }
  | { id: number; type: 'query'; tabId: string; sql: string; limitRows?: number }
  | { id: number; type: 'cancel'; tabId: string }
  | { id: number; type: 'check'; statements: string[] }
  | { id: number; type: 'listSchemas' }
  | { id: number; type: 'tableDefinition'; schema: string; table: string }
  | { id: number; type: 'tableColumns'; schema: string; table: string }
  | { id: number; type: 'schemaColumns'; schema: string }
  | { id: number; type: 'tableSizes'; schema: string }
  | { id: number; type: 'createStatement'; kind: 'table' | 'schema'; schema: string; table?: string }
  | { id: number; type: 'setPrefs'; prefs: Preferences }
  | { id: number; type: 'charsets' }
  | { id: number; type: 'listDatabases' }
  | { id: number; type: 'probeDatabase'; database: string }

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | {
      id: number
      ok: false
      error: {
        message: string
        code?: string
        errno?: number
        sqlState?: string
        /** The statement that failed, and where in it the server pointed. */
        statement?: string
        position?: number
      }
    }

export type WorkerEvent =
  | { event: 'status'; status: SessionStatus; message?: string; serverVersion?: string }
  | { event: 'log'; level: 'info' | 'warn' | 'error'; message: string }

export type WorkerMessage = WorkerResponse | WorkerEvent

export function isWorkerEvent(msg: WorkerMessage): msg is WorkerEvent {
  return 'event' in msg
}

/** Result payload shapes, keyed by request type. */
export interface WorkerResults {
  /** `database` is the Postgres database the connection opened, which it may have chosen itself. */
  connect: { serverVersion: string; database?: string }
  disconnect: void
  test: { serverVersion: string; latencyMs: number; database?: string }
  query: QueryOutcome
  cancel: { killed: boolean }
  /** One verdict per statement, in the order they were sent. */
  check: StatementCheck[]
  listSchemas: SchemaInfo[]
  tableDefinition: TableDefinition
  tableColumns: string[]
  /** table name -> column names, for the whole schema. Feeds code completion. */
  schemaColumns: Record<string, string[]>
  /** table name -> size on disk, for the tables of one schema. */
  tableSizes: Record<string, TableSize>
  createStatement: string
  setPrefs: void
  charsets: { charset: string; collations: string[] }[]
  /** Databases the login may open — empty on MySQL, whose tree lists them as schemas. */
  listDatabases: string[]
  probeDatabase: void
}
