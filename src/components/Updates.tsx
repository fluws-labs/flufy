import { useEffect } from "react"
import { checkUpdates, downloadUpdate, installUpdate, showUpdates, useUpdates } from "../state/updates"
import { isTauri } from "../lib/tauri"
import { Icon, Spinner } from "./ui"
import "../styles/updates.css"

export function UpdateButton({ compact = false }: { compact?: boolean }) {
  const phase = useUpdates((s) => s.phase)
  const version = useUpdates((s) => s.update?.version)
  if (!isTauri) return null
  const label = phase === "ready" ? "Reiniciar para actualizar" : phase === "downloading" ? "Descargando…" : version ? `Actualizar a ${version}` : "Actualizaciones"
  return <button type="button" className={`btn update-button${version ? " has-update" : ""}${compact ? " compact" : ""}`} onClick={showUpdates} title={label}>
    <Icon name={phase === "downloading" ? "loading" : "cloud-download"} spin={phase === "downloading"} />
    {!compact && <span>{label}</span>}
    {compact && version && <span className="update-dot" aria-hidden="true" />}
  </button>
}

export function UpdatesHost() {
  const { open, version, update, phase, downloaded, total, error, checkedAt, policy } = useUpdates()
  const close = () => useUpdates.setState({ open: false })
  useEffect(() => {
    if (!open || phase === "installing") return
    const listener = (e: KeyboardEvent) => { if (e.key === "Escape") close() }
    window.addEventListener("keydown", listener)
    return () => window.removeEventListener("keydown", listener)
  }, [open, phase])
  if (phase === "installing") return <div className="update-installing" role="alert" aria-busy="true"><Spinner /><strong>Instalando actualización…</strong><span>Flufy volverá a abrirse con la nueva versión.</span></div>
  if (!open) return null
  const percent = total ? Math.min(100, Math.floor(downloaded * 100 / total)) : null
  return <section className="updates-panel" role="dialog" aria-label="Actualizaciones de Flufy">
    <div className="updates-head"><h2>Actualizaciones de Flufy</h2><button type="button" className="btn" aria-label="Cerrar actualizaciones" onClick={close}><Icon name="close" /></button></div>
    <p className="updates-version">Versión instalada: {version || update?.currentVersion || "…"}</p>
    {policy?.localBuild && <p className="updates-version">Compilación local: {policy.localBuild} · Incluye cambios todavía no publicados.</p>}
    {policy && !policy.requiresSourceIntegration && <p className="updates-version">Edición: {policy.edition}</p>}
    {policy?.requiresSourceIntegration && <div className="updates-notes" role="note"><strong>Edición local · {policy.edition}</strong><p>Esta app incluye mejoras propias. Para conservarlas, las nuevas versiones se integran en el código y se instala la compilación combinada. El instalador público reemplazaría estas mejoras.</p><p>Se siguen consultando las novedades; la descarga e instalación directas están protegidas.</p></div>}
    {error && <p className="updates-error" role="alert">{error}</p>}
    {update ? <>
      <h3>{phase === "ready" ? "Lista para instalar" : "Nueva versión disponible"}: {update.version}</h3>
      {update.notes && <div className="updates-notes">{update.notes}</div>}
      {phase === "downloading" && <div aria-live="polite">
        <progress aria-label="Descarga de actualización" max={100} {...(percent === null ? {} : { value: percent })} />
        <p>{percent === null ? `${Math.round(downloaded / 1024 / 1024)} MB descargados` : `${percent}% descargado`} · Podés seguir trabajando.</p>
      </div>}
      <div className="updates-actions">
        {phase === "available" && !policy?.requiresSourceIntegration && <button type="button" className="btn btn-primary" onClick={() => void downloadUpdate()}><Icon name="cloud-download" />{error ? "Reintentar descarga" : "Descargar actualización"}</button>}
        {phase === "ready" && !policy?.requiresSourceIntegration && <button type="button" className="btn btn-primary" onClick={() => void installUpdate()}><Icon name="debug-restart" />Instalar y reiniciar</button>}
        <button type="button" className="btn" onClick={close}>Más tarde</button>
      </div>
    </> : <p>{phase === "checking" ? "Buscando actualizaciones…" : error ? "Tu versión actual sigue disponible. Podés reintentar." : checkedAt ? policy?.localBuild ? "Estás al día con las versiones oficiales publicadas." : "Tenés la última versión." : "Buscá si hay una versión nueva."}</p>}
    {!["downloading", "ready"].includes(phase) && <button type="button" className="btn" disabled={phase === "checking"} onClick={() => void checkUpdates()}><Icon name="refresh" spin={phase === "checking"} />Buscar actualizaciones</button>}
  </section>
}
