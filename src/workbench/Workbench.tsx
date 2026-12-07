import { useEffect, useRef, useState } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { useLayout, type ViewId } from "../state/layout"
import { initProject, openProject, useProject, pickProject } from "../state/project"
import { basename } from "../lib/paths"
import { bindAgentProject, loadAgentMetaWhenReady, startEventStream, useAgent } from "../state/agent"
import { AccountsEditor } from "../editor/AccountsEditor"
import { initAttention } from "../state/attention"
import { initApprovals } from "../state/approvals"
import { initUnseen } from "../state/unseen"
import { startUsagePolling } from "../state/usage"
import { startRoutines } from "../state/routines"
import { startAgentProfile } from "../state/agentProfile"
import { startTeams } from "../state/teams"
import { startAutoSpeech } from "../state/auto-speech"
import { startResources } from "../state/resources"
import { TeamsView } from "../views/TeamsView"
import { startOutputCapture } from "../state/output"
import { ensureShells, startAgentTerminals } from "../state/terminals"
import { bindRoot } from "../state/workspace"
import { initFeatures } from "../state/features"
import { registerBuiltinCommands } from "../commands/builtin"
import { installKeybindings } from "../commands/registry"
import { isTauri, onWindowEvent } from "../lib/tauri"
import { isMainWindow } from "../lib/windows"
import { startWindowTitle } from "../state/windowTitle"
import { closeThisWindow, closeToTray, hideToTray, hubAvailable, listenWindowClose, requestQuit } from "../state/hub"
import { listenBubbleDock } from "../state/bubbles"
import { useZoom } from "../state/zoom"
import { ActivityBar, StatusBar, TitleBar } from "./Chrome"
import { WorkspaceCenter } from "./WorkspaceCenter"
import { EditorArea } from "../editor/EditorArea"
import { AgentPanel } from "../agent/AgentPanel"
import { ExplorerView } from "../views/ExplorerView"
import { SearchView } from "../views/SearchView"
import { ScmView } from "../views/ScmView"
import { AgentsView } from "../views/AgentsView"
import { PullRequestsView } from "../views/PullRequestsView"
import { RoutinesView } from "../views/RoutinesView"
import { MemoryView } from "../views/MemoryView"
import { BrowserView } from "../views/BrowserView"
import { ProfileView } from "../views/ProfileView"
import { Sash } from "../components/Sash"
import { QuickInput } from "../components/QuickInput"
import { ContextMenuHost } from "../components/ContextMenu"
import { DialogHost } from "../components/Dialog"
import { ImageLightbox } from "../components/ImageLightbox"
import { Toasts } from "../components/Toasts"
import { Icon, Kbd, Spinner } from "../components/ui"
import { Logo } from "../components/Logo"
import { UpdatesHost } from "../components/Updates"
import { startUpdates } from "../state/updates"
import { useStudio } from "../state/studio"
import { StudioWorkspace } from "./StudioWorkspace"

const VIEW_COMPONENTS: Record<ViewId, () => React.ReactElement> = {
  explorer: ExplorerView,
  search: SearchView,
  scm: ScmView,
  agents: AgentsView,
  prs: PullRequestsView,
  routines: RoutinesView,
  teams: TeamsView,
  memory: MemoryView,
  browser: BrowserView,
  profile: ProfileView,
}

let booted = false

function boot() {
  if (booted) return
  booted = true
  registerBuiltinCommands()
  installKeybindings()
  useZoom.getState().apply()
  startOutputCapture()
  initAttention()
  initApprovals()
  initUnseen()
  startUpdates()
  void initProject().then(() => {
    const root = useProject.getState().root
    bindAgentProject(root)
    startEventStream()
    void loadAgentMetaWhenReady()
    startUsagePolling()
    startRoutines()
    startAgentProfile()
    startTeams()
    startAutoSpeech()
    startResources()
    if (!root) return
    bindRoot(root)
    initFeatures()
    void ensureShells()
    startAgentTerminals()
  })
  if (isTauri) {
    void getCurrentWindow().onCloseRequested(async (event) => {
      event.preventDefault()
      if (!isMainWindow()) {
        await closeThisWindow()
        return
      }
      if (closeToTray() && (await hubAvailable())) await hideToTray()
      else await requestQuit()
    })
    if (isMainWindow()) onWindowEvent("hub://quit", () => void requestQuit())
    listenBubbleDock()
    listenWindowClose()
    startWindowTitle()
  }
}

function SideBar() {
  const view = useLayout((s) => s.activeView)
  const View = VIEW_COMPONENTS[view] ?? ExplorerView
  return (
    <aside className="side-bar">
      <View />
    </aside>
  )
}

const WELCOME_POINTS = [
  { icon: "sparkle", title: "Agente en tu código", text: "Leé, editá y ejecutá con el agente sin salir de la app." },
  { icon: "git-pull-request", title: "Cambios bajo control", text: "Revisá cada diff hunk por hunk antes de aceptarlo." },
  { icon: "organization", title: "Todo en una ventana", text: "Chat, terminal, equipos y archivos en el mismo lugar." },
]

function NoProject() {
  const error = useProject((s) => s.error)
  const recent = useProject((s) => s.recent)
  const [accounts, setAccounts] = useState(false)
  if (accounts) return <div className="doc-page"><button type="button" className="btn" onClick={() => setAccounts(false)}><Icon name="arrow-left" /> Volver</button><AccountsEditor /></div>
  return (
    <div className="no-project">
      <div className="no-project-inner">
        <div className="no-project-glow" aria-hidden="true" />
        <section className="no-project-hero">
          <div className="welcome-mark"><Logo size={88} className="welcome-logo-svg" /></div>
          <span className="welcome-kicker">Tu espacio de trabajo</span>
          <h1>Bienvenido a <span>Flufy</span></h1>
          <p className="welcome-lead">El agente que lee, edita y ejecuta en tu proyecto, al lado del editor. Elegí una carpeta y empezá.</p>
          {error && <div className="view-error">{error}</div>}
          <div className="welcome-actions">
            <button type="button" className="btn btn-primary btn-lg" onClick={() => void pickProject()}>
              <Icon name="folder-opened" /> Abrir carpeta
            </button>
            <button type="button" className="btn btn-lg" onClick={() => setAccounts(true)}>
              <Icon name="account" /> Cuentas de IA
            </button>
          </div>
          <div className="welcome-points">
            {WELCOME_POINTS.map((point) => (
              <div key={point.title} className="welcome-point">
                <span className="welcome-point-icon"><Icon name={point.icon} /></span>
                <span>
                  <strong>{point.title}</strong>
                  <em>{point.text}</em>
                </span>
              </div>
            ))}
          </div>
        </section>
        {recent.length > 0 && (
          <section className="welcome-recent">
            <header className="welcome-recent-head">
              <Icon name="history" />
              <span>Proyectos recientes</span>
            </header>
            <div className="welcome-recent-grid">
              {recent.slice(0, 6).map((p) => (
                <button key={p} type="button" className="welcome-recent-card" title={p} onClick={() => void openProject(p)}>
                  <span className="welcome-recent-icon"><Icon name="root-folder" /></span>
                  <span className="welcome-recent-text">
                    <strong>{basename(p)}</strong>
                    <em>{p}</em>
                  </span>
                  <Icon name="arrow-right" className="welcome-recent-go" />
                </button>
              ))}
            </div>
          </section>
        )}
        <p className="welcome-hint">
          Atajos: <Kbd>Ctrl</Kbd> <Kbd>J</Kbd> panel inferior · <Kbd>Ctrl</Kbd> <Kbd>Shift</Kbd> <Kbd>A</Kbd> sesiones
        </p>
      </div>
    </div>
  )
}

function Startup() {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 15000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div className="workbench">
      <TitleBar />
      <div className="startup">
        <div className="startup-inner">
          <Logo size={72} className="welcome-logo-svg pulse" />
          <Spinner size={18} />
          <h2>Conectando con el motor de IA…</h2>
          <p>{slow ? "Está tardando más de lo normal. Podés reintentar sin cerrar la app." : "La primera vez puede tardar unos segundos."}</p>
          {slow && <button type="button" className="btn btn-sm" onClick={() => void loadAgentMetaWhenReady()}><Icon name="refresh" /> Reintentar</button>}
        </div>
      </div>
      <UpdatesHost />
      <DialogHost />
      <Toasts />
    </div>
  )
}

function EngineError({ message }: { message: string }) {
  return (
    <div className="workbench">
      <TitleBar />
      <div className="startup">
        <div className="startup-inner">
          <Logo size={72} className="welcome-logo-svg" />
          <h2>No pudimos conectar con el motor</h2>
          <p className="startup-error">{message}</p>
          <button type="button" className="btn btn-primary" onClick={() => void loadAgentMetaWhenReady()}><Icon name="refresh" /> Reintentar</button>
        </div>
      </div>
      <UpdatesHost />
      <DialogHost />
      <Toasts />
    </div>
  )
}

export function Workbench() {
  const studioMode = useStudio(s => s.mode)
  const modelsLoaded = useAgent((s) => s.modelsLoaded)
  const modelsError = useAgent((s) => s.modelsError)
  const modelCount = useAgent((s) => s.models.length)
  const [setup, setSetup] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previousModelCount, setPreviousModelCount] = useState<number | null>(null)
  if (modelsLoaded && previousModelCount !== modelCount) {
    setPreviousModelCount(modelCount)
    if (modelCount === 0) setSetup(true)
  }
  const ready = useProject((s) => s.ready)
  const root = useProject((s) => s.root)
  const sidebarVisible = useLayout((s) => s.sidebarVisible)
  const activeView = useLayout((s) => s.activeView)
  const sidebarWidth = useLayout((s) => s.sizes.sidebarWidth)
  const agentVisible = useLayout((s) => s.agentVisible)
  const agentWidth = useLayout((s) => s.sizes.agentWidth)
  const focusChat = useLayout((s) => s.focusChat)
  const chatExpanded = useLayout(s => s.chatExpanded)
  const focusStudioChat = chatExpanded && (studioMode === "research" || studioMode === "team")
  const profileFull = activeView === "profile"
  const profileWithChat = profileFull && agentVisible
  const start = useRef(0)

  useEffect(() => {
    boot()
  }, [])

  useEffect(() => {
    const fit = () => useLayout.getState().fitToViewport()
    fit()
    window.addEventListener("resize", fit)
    return () => window.removeEventListener("resize", fit)
  }, [])

  if (!ready)
    return (
      <div className="boot">
        <Logo size={80} className="welcome-logo-svg pulse" />
        <Spinner size={18} />
        <span>Levantando Fluws…</span>
      </div>
    )

  if (!modelsLoaded) {
    return modelsError ? <EngineError message={modelsError} /> : <Startup />
  }

  if (setup || modelCount === 0) return (
    <div className="workbench">
      <TitleBar />
      <AccountsEditor onboarding onContinue={() => setSetup(false)} />
      <UpdatesHost />
      <DialogHost />
      <Toasts />
    </div>
  )

  return (
    <div className={`workbench studio-workbench${studioMode === "code" ? " code-reading-mode" : ""}`}>
      <TitleBar />
      <div className={`workbench-main${focusChat ? " focus-chat" : ""}${profileFull ? " profile-full" : ""}${profileWithChat ? " profile-chat" : ""}`}>
        <ActivityBar />
        {profileWithChat ? (
          <>
            {!focusChat && (
              <main className="center profile-stage">
                <ProfileView />
              </main>
            )}
            {!focusChat && (
              <Sash
                orientation="vertical"
                onDrag={(delta) => {
                  if (start.current === 0) start.current = useLayout.getState().sizes.agentWidth
                  useLayout.getState().setAgentWidth(start.current - delta)
                }}
                onDragEnd={() => {
                  start.current = 0
                }}
                onDoubleClick={() => useLayout.getState().applyPreset(agentWidth > window.innerWidth * 0.5 ? "balanced" : "agent")}
              />
            )}
            <div className="agent-slot" style={focusChat ? { flex: 1 } : { width: previewOpen ? Math.max(agentWidth, 720) : agentWidth }}>
              <AgentPanel previewOpen={previewOpen} onPreviewOpen={() => setPreviewOpen(true)} onPreviewClose={() => setPreviewOpen(false)} />
            </div>
          </>
        ) : profileFull ? (
          <main className="center profile-stage">
            <ProfileView />
          </main>
        ) : (
          <>
            {sidebarVisible && !focusStudioChat && (
              <>
            <div className="side-bar-slot" style={{ width: sidebarWidth }}>
              <SideBar />
            </div>
            <Sash
              orientation="vertical"
              onDrag={(delta) => {
                if (start.current === 0) start.current = useLayout.getState().sizes.sidebarWidth
                useLayout.getState().setSidebarWidth(start.current + delta)
              }}
              onDragEnd={() => {
                start.current = 0
              }}
            />
          </>
        )}
        {((root && studioMode !== "code") || !focusChat) && (
          <WorkspaceCenter hasProject={!!root} showPanel={studioMode === "code"}>
            {root ? studioMode !== "code" ? <StudioWorkspace mode={studioMode} /> : <EditorArea /> : <NoProject />}
          </WorkspaceCenter>
        )}
        {(!root || studioMode === "code") && agentVisible && (
          <>
            {!focusChat && (
              <Sash
                orientation="vertical"
                onDrag={(delta) => {
                  if (start.current === 0) start.current = useLayout.getState().sizes.agentWidth
                  useLayout.getState().setAgentWidth(start.current - delta)
                }}
                onDragEnd={() => {
                  start.current = 0
                }}
                onDoubleClick={() => useLayout.getState().applyPreset(agentWidth > window.innerWidth * 0.5 ? "balanced" : "agent")}
              />
            )}
            <div className="agent-slot" style={focusChat || !root ? { flex: 1 } : { width: previewOpen ? Math.max(agentWidth, 720) : agentWidth }}>
              <AgentPanel previewOpen={previewOpen} onPreviewOpen={() => setPreviewOpen(true)} onPreviewClose={() => setPreviewOpen(false)} />
            </div>
          </>
            )}
          </>
        )}
      </div>
      <StatusBar />
      <QuickInput />
      <ContextMenuHost />
      <DialogHost />
      <ImageLightbox />
      <UpdatesHost />
      <Toasts />
    </div>
  )
}
