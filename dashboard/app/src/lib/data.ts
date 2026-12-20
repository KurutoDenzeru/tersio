// Data contract mirroring cli/usage.ts; snapshots ride window.__TERSIO_SNAP for file://.
import {useCallback, useEffect, useRef, useState} from "react"
import {FX_SNAPSHOT, fxMoney, isCurrencyCode} from "./format"
import type {
    AgentHeadroom,
    AgentSessionTrace,
    AgentStats,
    AgentView,
    RangeKey,
    RtkRow,
} from "../../../../extensions/shared/agent-types.ts"

// The API contract is defined once in the backend; the dashboard re-exports it as its public type surface.
export type {
  AgentBucket,
  AgentCostMix,
  AgentErrorGroup,
  AgentErrorModelRow,
  AgentHeadroom,
  AgentHour,
  AgentModelPerformancePoint,
  AgentOverall,
  AgentProviderHour,
  AgentRequestRow,
  AgentRequestStats,
  AgentRow,
  AgentRtk,
  AgentSessionTrace,
  AgentStats,
  AgentTokenMix,
  AgentToolRow,
  AgentTraceMarker,
  AgentTraceRow,
  AgentTraceSpan,
  AgentTraceSpanKind,
  AgentTraceSummary,
  AgentTraceToolStat,
  AgentTraceTrack,
  AgentTypeShare,
  AgentView,
  AgentWindowInsight,
  AgentWindowPoint,
  AgentWindowSeries,
} from "../../../../extensions/shared/agent-types.ts"

export type AgentRange = RangeKey
export type RtkVerbRow = RtkRow

export interface RtkGain {
  commands: number
  input: number
  saved: number
  avgPct: number
  totalMs: number
  byCommand: RtkVerbRow[]
}

export interface RtkAdoption {
  sessions: number
  bashCalls: number
  eligibleCalls: number
  rtkCalls: number
  missedCalls: number
  adoptionPct: number
}

export const AGENT_RANGES: readonly AgentRange[] = ["1h", "24h", "7d", "30d", "90d", "all"]

export const AGENT_RANGE_LABEL: Record<AgentRange, string> = {
  "1h": "1 hour",
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
  all: "All time",
}

export function isAgentRange(v: unknown): v is AgentRange {
  return typeof v === "string" && (AGENT_RANGES as readonly string[]).includes(v)
}

/** One session row on the Traces page: a root session with its child transcripts folded in. */

/** The three payloads the request drawer renders: the output message, the journal entry, and the stats row. */
export interface AgentRequestPayload {
  /** The model's message, carried by the journal entry. `null` for a row with no payload. */
  output: unknown
  entry: unknown
  /** `assistant`, `toolResult`, `user`, or empty when the entry carries no message. */
  messageRole: string
  /** The agent state in force when the request ran. */
  agent: {
    model: string | null
    thinkingLevel: string | null
    mode: string | null
    fallback: boolean | null
  }
}

const EMPTY_AGENT_PAYLOAD: AgentRequestPayload = {
  output: null,
  entry: null,
  messageRole: "",
  agent: { model: null, thinkingLevel: null, mode: null, fallback: null },
}

/** One folded rtk verb: `rtk read`, `rtk grep`, with the bytes it kept and how many full commands it hides. */

/** rtk's own savings and adoption. `measured: false` means "not measured", never "saved nothing". */

export const AGENT_VIEWS: readonly AgentView[] = [
  "all",
  "overview",
  "models",
  "providers",
  "costs",
  "carbon",
  "requests",
  "errors",
  "traces",
  "tools",
  "projects",
]

/** One snapshot per window and view, so returning to a page is instant. */
const agentCache = new Map<string, AgentStats>()

/** Ask every mounted reader for a fresh read, the way a page change does. */
export function requestReload(): void {
  window.dispatchEvent(new Event("tersio:reload"))
}

/** The agent aggregate for one page; each view asks only for the parts it renders, keeping the payload small. */
export function useAgentData(
  range: AgentRange,
  view: AgentView,
  offset = 0,
): {
  agent: AgentStats | null
  loading: boolean
  /** True when the server never answered JSON: a stale process, not an empty database. */
  stale: boolean
} {
  const key = `${range}|${view}|${offset}`
  const [currentKey, setCurrentKey] = useState(key)
  const [agent, setAgent] = useState<AgentStats | null>(
    () => snapAgent() ?? agentCache.get(key) ?? null,
  )
  const [loading, setLoading] = useState(
    () => !isFileExport() && !agentCache.has(key) && !snapAgent(),
  )
  const [stale, setStale] = useState(false)

  if (currentKey !== key) {
    setCurrentKey(key)
    const held = snapAgent() ?? agentCache.get(key) ?? null
    setAgent(held)
    setLoading(!isFileExport() && !held)
  }

  useEffect(() => {
    if (isFileExport()) return
    const held = agentCache.get(key)
    if (held) {
      setAgent(held)
      setLoading(false)
    }
    let live = true
    const load = async (): Promise<void> => {
      try {
        const next = await getJSON<{ agent: AgentStats }>(
          `api/agent?range=${range}&view=${view}&offset=${offset}`,
        )
        if (!live) return
        agentCache.set(key, next.agent)
        setAgent(next.agent)
        setStale(false)
        setLoading(false)
      } catch {
        // A newer page against an older server process: the route answers with HTML, so say so rather than blaming the db.
        if (live) {
          setStale(true)
          setLoading(false)
        }
      }
    }
    void load()
    const id = setInterval(() => {
      if (!document.hidden) void load()
    }, 30_000)
    const onVis = (): void => {
      if (!document.hidden) void load()
    }
    const onDemand = (): void => {
      void load()
    }
    document.addEventListener("visibilitychange", onVis)
    window.addEventListener("tersio:reload", onDemand)
    return () => {
      live = false
      clearInterval(id)
      document.removeEventListener("visibilitychange", onVis)
      window.removeEventListener("tersio:reload", onDemand)
    }
  }, [key, range, view, offset])

  return { agent, loading, stale }
}

/** One session transcript, for the Traces page's timeline. */
export function useSessionTrace(file: string | null): {
  trace: AgentSessionTrace | null
  loading: boolean
} {
  const [trace, setTrace] = useState<AgentSessionTrace | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!file || isFileExport()) {
      setTrace(null)
      return
    }
    let live = true
    setLoading(true)
    getJSON<AgentSessionTrace>(`api/agent/session?file=${encodeURIComponent(file)}`)
      .then((next) => {
        if (!live) return
        setTrace(next)
      })
      .catch(() => {
        if (live) setTrace(null)
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [file])

  return { trace, loading }
}

/** The journal payload behind one request, read when the request drawer opens. */
export function useAgentRequestEntry(
  file: string | null,
  entryId: string | null,
): { entry: AgentRequestPayload; loading: boolean } {
  const [entry, setEntry] = useState<AgentRequestPayload>(EMPTY_AGENT_PAYLOAD)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!file || !entryId || isFileExport()) {
      setEntry(EMPTY_AGENT_PAYLOAD)
      return
    }
    let live = true
    setLoading(true)
    getJSON<AgentRequestPayload>(
      `api/agent/entry?file=${encodeURIComponent(file)}&entry=${encodeURIComponent(entryId)}`,
    )
      .then((next) => {
        if (live) setEntry(next)
      })
      .catch(() => {
        if (live) setEntry(EMPTY_AGENT_PAYLOAD)
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [file, entryId])

  return { entry, loading }
}

/** One dashboard call: its JSON answer, or null when the server does not answer. A refusal still carries its reason. */
async function apiJson<T>(path: string, body?: unknown): Promise<T | null> {
  try {
    const r = await fetch(
      path,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
    )
    return (await r.json()) as T
  } catch {
    return null
  }
}

/** The canvas node layout, stored tersio-side so a dashboard restart on a new port keeps it. */
export async function fetchPipelinePositions(): Promise<Record<string, unknown> | null> {
  const body = await apiJson<{ positions?: Record<string, unknown> }>("/api/pipeline/positions")
  return body ? (body.positions ?? {}) : null
}

export async function postPipelinePositions(positions: Record<string, unknown>): Promise<boolean> {
  return (await apiJson<{ ok?: boolean }>("/api/pipeline/positions", { positions }))?.ok === true
}

/** One agent Tersio can point at the local headroom proxy. */
export interface HeadroomRouteTarget {
  name: string
  label: string
  /** True when the route points the agent's provider endpoint at the proxy. */
  routed: boolean
  /** True when the agent keeps its providers in headroom's own block, which headroom's writer edits. */
  durable: boolean
  /** The measured route, shown on the row. */
  detail?: string
  /** True when Tersio's tree is installed for this agent. */
  agentInstalled?: boolean
  /** True when the agent itself is on this machine, whatever state Tersio's tree is in. */
  agentPresent?: boolean
}

export interface HeadroomRouteState {
  targets: Array<HeadroomRouteTarget>
  endpoint?: string
  /** The port every routed agent points at. */
  port?: number
  /** Where the OMP session bridge serves its dashboard; null while none answers. */
  sessionBridgePort?: number | null
  /** Who compresses LiteLLM-provider models; native models are never part of this decision. */
  litellm?: LitellmCompressionState
}

export interface LitellmCompressionState {
  policy: "local" | "gateway" | "off"
  /** True when the optional managed gateway was enabled; the probes below are only taken then. */
  enabled: boolean
  gatewayUp: boolean | null
  compressorUp: boolean | null
}

export async function fetchRoutes(): Promise<HeadroomRouteState | null> {
  const body = await apiJson<{
    targets?: Array<HeadroomRouteTarget>
    endpoint?: string
    port?: number
    sessionBridgePort?: number | null
    litellm?: LitellmCompressionState
  }>("/api/headroom/route")
  return body?.targets
    ? {
        targets: body.targets,
        endpoint: body.endpoint,
        port: body.port,
        sessionBridgePort: body.sessionBridgePort,
        litellm: body.litellm,
      }
    : null
}

/** The Tools page reads Headroom's ledger after its usage rows, so a slow CLI never holds the table. */
export async function fetchHeadroomGain(): Promise<AgentHeadroom | null> {
  const baked = snap()?.headroom
  if (baked) return baked
  if (isFileExport()) return null
  const body = await apiJson<{ headroom?: AgentHeadroom }>("/api/headroom/gain")
  return body?.headroom ?? null
}

/** Starts headroom's own runtime; a route is useless while the proxy is down. */
export async function postHeadroomRuntime(): Promise<{
  ok: boolean
  detail?: string
  error?: string
} | null> {
  return apiJson("/api/headroom/runtime", {})
}

/** Points one agent at the proxy, or puts its old endpoint back. */
export async function postRoute(
  name: string,
  on: boolean,
): Promise<{ ok: boolean; detail: string; error?: string } | null> {
  return apiJson("/api/headroom/route", { name, on })
}
export interface CodeGraphStatusData {
  root?: string
  initialized: boolean
  nodeCount: number
  edgeCount: number
  fileCount: number
  dbSizeBytes: number
  isWatching: boolean
  watcherObserved?: boolean
  isIndexing: boolean
  lastUpdated?: number
  error?: string
  /** Symbols by kind, when the engine reports the breakdown. */
  nodesByKind?: Record<string, number>
  /** Files by language, when the engine reports the breakdown. */
  filesByLanguage?: Record<string, number>
  /** The session default is on; false means CodeGraph is off, so no index is kept or synced. */
  enabled?: boolean
  /** The configured sync: live, 5m, 15m, 1h or manual. */
  syncMode?: string
}

export async function fetchCodeGraphStatus(): Promise<CodeGraphStatusData | null> {
  if (isFileExport()) return null
  const body = await apiJson<{
    ok: boolean
    status: CodeGraphStatusData
    root?: string
    syncMode: string
    enabled: boolean
  }>("/api/codegraph/status")
  return body?.status
    ? { ...body.status, root: body.root, enabled: body.enabled, syncMode: body.syncMode }
    : null
}

export async function postCodeGraphSync(): Promise<{
  ok: boolean
  stats?: unknown
  error?: string
} | null> {
  return apiJson("/api/codegraph/sync", {})
}

/** One vendor row from the scorecard: the installed version against the latest release. */
export interface VendorRow {
  source: string
  pin: string | null
  upstream: string | null
}

/** Refreshes the scorecard and returns the row for one vendor tool. */
export async function checkVendor(tool: "Headroom" | "RTK"): Promise<VendorRow | null> {
  try {
    const check = await fetch("/api/upstream/check", {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
    })
    if (!check.ok) return null
    await fetch("/api/upstream")
    const r = await fetch("/api/upstream")
    if (!r.ok) return null
    const body = (await r.json()) as { card?: { sources?: VendorRow[] } }
    return body.card?.sources?.find((row) => row.source === tool) ?? null
  } catch {
    return null
  }
}

/** The vendor footer's actions: update in the background, or remove the binary. */
export async function postVendorAction(
  tool: "headroom" | "rtk",
  action: "update" | "uninstall",
): Promise<{ ok: boolean; detail: string; error?: string } | null> {
  return apiJson(`/api/vendor/${action}`, { tool })
}

export async function installHeadroom(
  budgetMs = 180_000,
): Promise<{ present: boolean; error: string | null }> {
  try {
    const start = (await fetch("/api/headroom/install", { method: "POST" }).then((r) =>
      r.json(),
    )) as { ok?: boolean; present?: boolean; error?: string } | null
    if (start?.present) return { present: true, error: null }
    if (start && start.ok === false)
      return { present: false, error: start.error ?? "the install could not start" }
    const started = Date.now()
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 3000))
      const job = (await fetch("/api/headroom/install")
        .then((r) => r.json())
        .catch(() => null)) as {
        present?: boolean
        code?: number | null
        error?: string | null
      } | null
      if (job?.present) return { present: true, error: null }
      if (job && job.code !== null && job.code !== undefined)
        return { present: false, error: job.error || "the pip run failed" }
      if (Date.now() - started > budgetMs)
        return {
          present: false,
          error: "the install is still running — check ~/.tersio/headroom-install.log",
        }
    }
  } catch {
    return { present: false, error: "the dashboard server refused the install request" }
  }
}

export interface HealthReport {
  tersio: string
  node: string
  platform: string
  /** The omp binary's version, when it is installed. */
  omp: string | null
  ompPath: string | null
  /** Config root, e.g. ~/.omp */
  ompDir: string | null
  pi: string | null
  piPath: string | null
  /** Config root, e.g. ~/.pi */
  piDir: string | null
  pig: string | null
  pigPath: string | null
  pigDir: string | null
  opencode: string | null
  opencodePath: string | null
  /** Config root, e.g. ~/.config/opencode */
  opencodeDir: string | null
  codex: string | null
  codexPath: string | null
  /** Config root, e.g. ~/.codex */
  codexDir: string | null
  /** The Claude Code binary's version, when it is installed. */
  claude: string | null
  claudePath: string | null
  /** Config root, e.g. ~/.claude */
  claudeDir: string | null
  dsh: string | null
  dshPath: string | null
  /** Config root, e.g. ~/.dsh */
  dshDir: string | null
  provider: string | null
  rtk: { present: boolean; version: string | null; path: string }
  headroom: { present: boolean; version: string | null; path: string }
  /** The versions this build's own tree pins for the Tersio-forked modes; pstack has no upstream version. */
  modes: { caveman: string | null; ponytail: string | null; pstack: string | null }
  /** Each mode's shipped version against the newest upstream the last check saw; null when unknown. */
  modeVersions?: Record<
    string,
    { installed: string | null; upstream: string | null; outdated: boolean | null }
  >
  home: string
}

export interface DoctorRow {
  label: string
  ok: boolean
  detail: string
  group: string
  /** Informational row: visible, but never counted as an issue or shown as a fix. */
  neutral?: boolean
  /** Advisory row: needs attention, but is not a missing install or failed check. */
  warn?: boolean
  /** Agent brand mark, for the host rows. */
  host?: string
  /** False when the agent itself is not on this machine; the row dims and stops hovering. */
  agentPresent?: boolean
}

export interface DoctorReport {
  rows: DoctorRow[]
  checkedAt: number
}

interface TersioSnap {
  /** Display currency baked by --currency or the stored default. */
  currency?: string
  agent?: AgentStats
  headroom?: AgentHeadroom
  health?: HealthReport
  doctor?: DoctorReport
}

declare global {
  interface Window {
    __TERSIO_SNAP?: TersioSnap | null
  }
}

function snap(): TersioSnap | null {
  return typeof window !== "undefined" && window.__TERSIO_SNAP ? window.__TERSIO_SNAP : null
}

function snapAgent(): AgentStats | null {
  return snap()?.agent ?? null
}

export function isFileExport(): boolean {
  return typeof window !== "undefined" && window.location.protocol === "file:"
}

async function getJSON<T>(path: string): Promise<T> {
  const res = await fetch(path)
  // A refusal (404 for a gone session, 403 outside the session folders) is not data.
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`)
  return (await res.json()) as T
}

export interface FxState {
  cur: string
  rates: Record<string, number>
  live: boolean
}

/** The currency this browser picked, or null when it never picked one or storage is blocked. */
function savedCurrency(): string | null {
  try {
    const saved = localStorage.getItem("tersio-fx-cur")
    return saved && isCurrencyCode(saved) ? saved : null
  } catch {
    return null
  }
}

export function useFx(): {
  fx: FxState
  money: (v: number) => string
  applyCurrency: (code: string) => void
} {
  const [fx, setFx] = useState<FxState>(() => {
    // The exporter bakes the display currency, so an exported file opens in the same currency.
    let cur = snap()?.currency ?? "USD"
    let rates = { ...FX_SNAPSHOT }
    try {
      const saved = savedCurrency()
      if (saved) cur = saved
      const savedFx = JSON.parse(localStorage.getItem("tersio-fx") ?? "null") as {
        rates?: Record<string, number>
      } | null
      if (savedFx?.rates?.USD === 1) rates = savedFx.rates
    } catch {
      // Private mode: snapshot defaults stand.
    }
    return { cur, rates, live: false }
  })

  // A pick made on this page, kept apart from localStorage, which may be blocked.
  const picked = useRef(false)

  // No pick saved in this browser: the server's currency (--currency, then the stored setting) stands, so a new port keeps it.
  useEffect(() => {
    if (isFileExport() || typeof fetch !== "function" || savedCurrency()) return
    let live = true
    fetch("/settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((d: { currency?: unknown } | null) => {
        const code = d?.currency
        // A pick made while this read was in flight wins.
        if (!live || typeof code !== "string" || !isCurrencyCode(code) || picked.current || savedCurrency()) return
        setFx((f) => ({ ...f, cur: code }))
      })
      .catch(() => {
        // No server answer: the currency shown stays.
      })
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    if (typeof fetch !== "function" || typeof AbortController === "undefined") return
    const ctl = new AbortController()
    const to = setTimeout(() => ctl.abort(), 4000)
    fetch("https://api.frankfurter.app/latest?from=USD", { signal: ctl.signal })
      .then((r) => r.json())
      .then((j: { rates?: Record<string, number> }) => {
        clearTimeout(to)
        if (!j?.rates) return
        const ok = Object.keys(FX_SNAPSHOT).every(
          (k) => k === "USD" || typeof j.rates?.[k] === "number",
        )
        if (!ok) return
        setFx((f) => {
          const rates = { USD: 1, ...j.rates } as Record<string, number>
          try {
            localStorage.setItem("tersio-fx", JSON.stringify({ rates, ts: Date.now() }))
          } catch {
            // Ignore quota errors.
          }
          return { ...f, rates, live: true }
        })
      })
      .catch(() => clearTimeout(to))
    return () => clearTimeout(to)
  }, [])

  const applyCurrency = useCallback((code: string) => {
    if (!isCurrencyCode(code)) return
    picked.current = true
    setFx((f) => ({ ...f, cur: code }))
    try {
      localStorage.setItem("tersio-fx-cur", code)
    } catch {
      // Ignore.
    }
    if (!isFileExport() && typeof fetch === "function") {
      fetch("currency", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currency: code }),
      }).catch(() => {
        // Best-effort persist; the picker already repainted.
      })
    }
  }, [])

  const money = useCallback((v: number) => fxMoney(v, fx.cur, fx.rates), [fx.cur, fx.rates])

  return { fx, money, applyCurrency }
}

export async function fetchHealth(): Promise<HealthReport | null> {
  const s = snap()?.health
  if (isFileExport()) return s ?? null
  try {
    return await getJSON<HealthReport>("health")
  } catch {
    return s ?? null
  }
}

export async function fetchDoctor(): Promise<DoctorReport | null> {
  const s = snap()?.doctor
  if (isFileExport()) return s ?? null
  try {
    return await getJSON<DoctorReport>("doctor")
  } catch {
    return s ?? null
  }
}

export async function postDoctorFix(): Promise<{ ok: boolean; failed: string[] } | null> {
  try {
    const res = await fetch("doctor/fix", { method: "POST" })
    return (await res.json()) as { ok: boolean; failed: string[] }
  } catch {
    return null
  }
}

export type UpdateSchedule = "off" | "daily" | "weekly" | "monthly"
export type UpdateStatus = "idle" | "checking" | "applying"

/** Mirrors the server's view in cli/dashboard-update.ts: one payload the toast and the About pane share. */
export interface UpdateView {
  current: string
  /** The version the running build carries, behind `current` until the page reloads. */
  running: string
  latest: string | null
  source: "npm" | "github" | null
  npmLatest: string | null
  available: boolean
  prompt: boolean
  schedule: UpdateSchedule
  lastCheck: number | null
  dueIn: number | null
  snoozeIn: number | null
  skipped: string | null
  status: UpdateStatus
  log: string[]
  error: string | null
}

export async function fetchUpdate(): Promise<UpdateView | null> {
  // A static export has no server, so it also has no update state to report.
  if (isFileExport()) return null
  try {
    return await getJSON<UpdateView>("api/update")
  } catch {
    return null
  }
}

/** The version baked into a static export, which cannot ask a server for one. */
export function snapshotVersion(): string | null {
  return snap()?.health?.tersio ?? null
}

export async function postUpdateCheck(): Promise<UpdateView | null> {
  try {
    const res = await fetch("api/update/check", { method: "POST" })
    return (await res.json()) as UpdateView
  } catch {
    return null
  }
}

export async function postUpdateApply(): Promise<UpdateView | null> {
  try {
    const res = await fetch("api/update/apply", { method: "POST" })
    return (await res.json()) as UpdateView
  } catch {
    return null
  }
}

export interface UpdatePrefs {
  schedule?: UpdateSchedule
  action?: "snooze" | "now" | "skip"
  version?: string
}

export async function postUpdatePrefs(prefs: UpdatePrefs): Promise<UpdateView | null> {
  try {
    const res = await fetch("api/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(prefs),
    })
    return (await res.json()) as UpdateView
  } catch {
    return null
  }
}
