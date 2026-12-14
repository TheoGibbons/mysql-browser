import { useState } from 'react'
import {
  DEFAULT_PREFERENCES,
  connectionPreferences,
  type ConnectionConfig,
  type Preferences
} from '@shared/types'
import { Modal } from './ui/Modal'
import { useAppStore } from '../store'

interface Props {
  /** Edits are stored on this connection as overrides of the defaults. */
  connection: ConnectionConfig
  onClose(): void
}

interface NumberFieldProps {
  label: string
  value: number
  onChange(value: number): void
  hint?: string
  min?: number
  suffix?: string
}

function NumberField({ label, value, onChange, hint, min = 0, suffix }: NumberFieldProps): JSX.Element {
  return (
    <>
      <label>{label}</label>
      <div className="row" style={{ gap: 6 }}>
        <input
          className="field"
          style={{ width: 110 }}
          type="number"
          min={min}
          value={Number.isFinite(value) ? value : 0}
          onChange={(e) => onChange(Math.max(min, Number(e.target.value) || 0))}
        />
        {suffix && <span className="hint">{suffix}</span>}
      </div>
      {hint && <div className="prefs-hint">{hint}</div>}
    </>
  )
}

export function PreferencesDialog({ connection, onClose }: Props): JSX.Element {
  const setConnections = useAppStore((s) => s.setConnections)

  const [prefs, setPrefs] = useState<Preferences>(() => connectionPreferences(connection))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const patch = (next: Partial<Preferences>): void => setPrefs((p) => ({ ...p, ...next }))

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      // Store only the values that differ from the defaults, so a later change
      // to a default still reaches this connection. Going by the defaults' keys
      // also drops any stored key that is no longer a preference.
      const overrides: Partial<Preferences> = {}
      for (const key of Object.keys(DEFAULT_PREFERENCES) as (keyof Preferences)[]) {
        if (prefs[key] !== DEFAULT_PREFERENCES[key]) overrides[key] = prefs[key]
      }
      // Saving also hands the new values to this connection's open tabs.
      const next = await window.api.connections.save({ ...connection, prefs: overrides })
      setConnections(next)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`Preferences — ${connection.name}`}
      width={700}
      onClose={onClose}
      footer={
        <>
          <button
            className="btn"
            style={{ minWidth: 110 }}
            onClick={() => setPrefs({ ...DEFAULT_PREFERENCES })}
          >
            Reset defaults
          </button>
          {error && (
            <span className="hint" style={{ color: 'var(--error)' }}>
              {error}
            </span>
          )}
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={saving}>
            OK
          </button>
        </>
      }
    >
      <div className="banner info" style={{ marginBottom: 10, borderRadius: 3 }}>
        These settings only apply to <strong>{connection.name}</strong>
      </div>

      <fieldset className="group">
        <legend>General</legend>
        <div className="prefs-grid">
          <NumberField
            label="Auto-save interval:"
            value={prefs.autoSaveIntervalSec}
            onChange={(v) => patch({ autoSaveIntervalSec: v })}
            suffix="seconds"
            hint="Seconds between tab auto-saves. Set to 0 to only save on close."
          />
          <NumberField
            label="Max tab size to save:"
            value={prefs.maxTabSizeToSave}
            onChange={(v) => patch({ maxTabSizeToSave: v })}
            suffix="characters"
            hint="SQL longer than this is cut off when the tab is saved, with a warning added at the top. Results with more cells (rows × columns) than this are saved without their result grid."
          />
        </div>
      </fieldset>

      <fieldset className="group" style={{ marginBottom: 0 }}>
        <legend>Database Session</legend>
        <div className="prefs-grid">
          <NumberField
            label="DBMS connection keep-alive interval:"
            value={prefs.keepAliveIntervalSec}
            onChange={(v) => patch({ keepAliveIntervalSec: v })}
            suffix="seconds"
            hint="Time interval between sending keep-alive messages to DBMS. Set to 0 to not send keep-alive messages."
          />
          <NumberField
            label="DBMS connection read timeout interval:"
            value={prefs.readTimeoutSec}
            onChange={(v) => patch({ readTimeoutSec: v })}
            suffix="seconds"
            hint="The maximum amount of time the query can take to return data from the DBMS. Set 0 to skip the read timeout."
          />
          <NumberField
            label="DBMS connection timeout interval:"
            value={prefs.connectTimeoutSec}
            onChange={(v) => patch({ connectTimeoutSec: v })}
            suffix="seconds"
            hint="Maximum time to wait before a connection attempt is aborted."
          />
        </div>
      </fieldset>
    </Modal>
  )
}
