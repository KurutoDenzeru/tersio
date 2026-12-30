// Node option surfaces: shadcn dialogs for the mode levels, side drawers for hosts and the wrap center. Every control that used to live in the fold panel or the Modes tab lands here.
import {useCallback, useEffect, useRef, useState} from "react"
import {AgentLogo} from "@/components/agent-logos"
import {Icon} from "@/components/icon"
import {Button} from "@/components/ui/button"
import {Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,} from "@/components/ui/dialog"
import {Progress} from "@/components/ui/progress"
import {
    Drawer,
    DrawerContent,
    DrawerDescription,
    DrawerFooter,
    DrawerHeader,
    DrawerTitle,
} from "@/components/ui/drawer"
import {Alert, AlertDescription, AlertTitle} from "@/components/ui/alert"
import {Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue,} from "@/components/ui/select"
import {Switch} from "@/components/ui/switch"
import {Spinner} from "@/components/ui/spinner"
import {Skeleton} from "@/components/ui/skeleton"
import {useToast} from "../toaster"
import {cn} from "cn"
import {
    checkVendor,
    fetchHealth,
    fetchRoutes,
    type TokenfoldRouteTarget,
    type HealthReport,
    type LitellmCompressionState,
    postRoute,
    postVendorAction,
    type VendorRow,
} from "@/lib/data"
import type {DefaultsPayload, HostAction, HostState, NodeId} from "./pipeline-model"
import {
    ABOUT,
    CODEGRAPH_SYNC_OPTIONS,
    DEFAULT_ROWS_UI,
    HOSTS,
    MODES,
    NO_EXTENSION_HOSTS,
    nodeGlyph,
    nodeTitle,
    nodeValue,
    OFF_DEFAULTS,
    OMP_SESSION_ONLY_DISCLOSURE,
    PICKER,
    TRIM2_HOSTS,
    versionOf,
} from "./pipeline-model"
import type {ModeState} from "./shell"

type HostId = "omp" | "pi" | "pig" | "opencode" | "dsh" | "codex" | "claude"

export interface NodeSurfaceProps {
  node: NodeId
  open: boolean
  onOpenChange: (open: boolean) => void
  modes: ModeState | null
  hostState: HostState
  /** False while the page still reads its first state; every drawer section waits on the same signal. */
  loaded: boolean
  busy: NodeId | null
  onSet: (node: NodeId, field: string, value: string | boolean, host?: HostId) => void
  onHostAction: (node: NodeId, action: HostAction) => void
  onSaved: () => void
}

/** One selectable level card: label, optional hint, and a check that pops in on select. */
function LevelCard({
  label,
  hint,
  active,
  disabled,
  onClick,
}: {
  label: string
  hint?: string
  active: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group relative flex min-h-[52px] flex-col items-start justify-center gap-0.5 overflow-hidden rounded-lg border px-3 py-2 text-left transition-all duration-200",
        active
          ? "border-accent/60 bg-accent-soft"
          : "border-line hover:-translate-y-px hover:border-accent/40 hover:bg-track/40",
        disabled && "cursor-default opacity-50 hover:translate-y-0",
      )}
    >
      <span
        className={cn(
          "mono truncate text-[11px] font-semibold",
          active ? "text-ink" : "text-dim group-hover:text-ink",
        )}
      >
        {label}
      </span>
      {hint ? <span className="mono truncate text-[9px] text-dim">{hint}</span> : null}
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-2 right-2 grid size-3.5 place-items-center rounded-full border transition-transform duration-150",
          active ? "scale-100 border-accent bg-accent text-panel" : "scale-0 border-line",
        )}
      >
        <Icon name="check" className="size-2.5" />
      </span>
    </button>
  )
}

/** A settings row: the title and hint on the left, a switch on the right. */
function ToggleRow({
  title,
  hint,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: string
  hint: string
  checked: boolean
  disabled?: boolean
  onCheckedChange: (on: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-line bg-track/20 px-3.5 py-3">
      <div className="min-w-0">
        <p className="m-0 text-[12px] font-semibold">{title}</p>
        <p className="m-0 mt-0.5 text-[10px] leading-snug text-dim">{hint}</p>
      </div>
      <Switch size="sm" checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
    </div>
  )
}

/** Shown when a vendor binary is not on the machine: configure nothing, install from the footer. */
function NotInstalledNote({ tool }: { tool: string }) {
  return (
    <Alert>
      <Icon name="circle-exclamation-point" className="size-4" />
      <AlertTitle className="mono text-[11px]">{tool} is not installed</AlertTitle>
      <AlertDescription className="text-[10px] leading-snug">
        Install it from the footer below to configure it and see its version.
      </AlertDescription>
    </Alert>
  )
}

function SurfaceHeader({ node, version }: { node: NodeId; version?: string | null }) {
  const glyph = nodeGlyph(node)
  return (
    <span className="flex items-center gap-2">
      {glyph ? (
        <span aria-hidden="true" className="text-[13px] leading-none">
          {glyph}
        </span>
      ) : null}
      <span className="min-w-0 truncate text-sm font-semibold">{nodeTitle(node)}</span>
      {version ? (
        <span className="mono ml-auto shrink-0 rounded border border-success/40 px-1.5 py-0.5 text-[9px] leading-none text-success">
          {version}
        </span>
      ) : null}
    </span>
  )
}

/** The mode levels for one agent's own section, which wins over the shared store it inherits from. */
export function AgentModes({ host, onSaved }: { host: HostId; onSaved: () => void }) {
  const toast = useToast()
  const [current, setCurrent] = useState<DefaultsPayload>(OFF_DEFAULTS)
  const [trim2Stats, setTrim2Stats] = useState<{
    bytesSaved: number
    calls: number
    retrievals: number
  } | null>(null)
  const supportsTrim2 = TRIM2_HOSTS[host] === true
  const [loaded, setLoaded] = useState(false)
  const revisions = useRef<Partial<Record<keyof DefaultsPayload, number>>>({})
  const confirmed = useRef<DefaultsPayload>(OFF_DEFAULTS)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const pending = useRef(0)
  const generation = useRef(0)

  const load = useCallback(() => {
    const started = generation.current
    fetch("/settings")
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          d:
            | (Partial<DefaultsPayload> & {
                hosts?: Record<string, Partial<Record<string, string | boolean>>>
              })
            | null,
        ) => {
          if (!d || pending.current || started !== generation.current) return
          const section: Partial<Record<string, string | boolean>> = d.hosts?.[host] ?? {}
          const pick = (key: keyof DefaultsPayload, fallback: string | boolean): string | boolean =>
            section[key] ?? (d as Partial<Record<string, string | boolean>>)[key] ?? fallback
          const next: DefaultsPayload = {
            comboDefault: String(pick("comboDefault", "off")),
            comboLevel: "custom",
            cavemanDefault: String(pick("cavemanDefault", "off")),
            trim2Default: section.trim2Default === true,
            rtkDefault:
              typeof pick("rtkDefault", false) === "boolean"
                ? Boolean(pick("rtkDefault", false))
                : false,
            ponytailDefault: String(pick("ponytailDefault", "off")),
            pstackDefault: String(pick("pstackDefault", "off")),
            tokenfoldDefault: String(pick("tokenfoldDefault", "off")),
            codegraphDefault: String(pick("codegraphDefault", "on")),
            codegraphSync: typeof d.codegraphSync === "string" ? d.codegraphSync : "live",
          }
          confirmed.current = next
          setCurrent(next)
        },
      )
      .catch(() => {
        /* keep what is on screen; the rows still save */
      })
      .finally(() => setLoaded(true))
  }, [host])
  useEffect(() => {
    load()
  }, [load])
  useEffect(() => {
    setTrim2Stats(null)
    if (!supportsTrim2) return
    let active = true
    fetch("/api/trim2")
      .then((response) => {
        if (!response.ok) throw new Error("Statistics unavailable")
        return response.json()
      })
      .then(
        (data: {
          hosts?: Record<string, { bytesSaved: number; calls: number; retrievals: number }>
        }) => {
          if (active) setTrim2Stats(data.hosts?.[host] ?? null)
        },
      )
      .catch(() => {
        if (active) setTrim2Stats(null)
      })
    return () => {
      active = false
    }
  }, [host, supportsTrim2])

  const saveValue = (
    field: keyof DefaultsPayload,
    value: string | boolean,
    label: string,
    shared: boolean,
  ): void => {
    const revision = (revisions.current[field] ?? 0) + 1
    revisions.current[field] = revision
    generation.current++
    pending.current++
    setCurrent((c) => ({ ...c, [field]: value }))
    queue.current = queue.current.then(async () => {
      try {
        const response = await fetch("/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(shared ? { [field]: value } : { [field]: value, host }),
        })
        const data: { ok?: boolean; error?: string } = await response.json()
        if (!data?.ok)
          throw new Error(data?.error ?? (shared ? "Unknown sync mode" : "Unknown level"))
        confirmed.current = { ...confirmed.current, [field]: value }
        onSaved()
        toast(
          `${label} saved`,
          shared ? "Applies to every agent" : `Applies to new ${host} sessions`,
          "check",
        )
      } catch (error) {
        setCurrent((c) =>
          revisions.current[field] === revision ? { ...c, [field]: confirmed.current[field] } : c,
        )
        const message =
          error instanceof TypeError || error instanceof SyntaxError
            ? "The dashboard server did not answer."
            : error instanceof Error
              ? error.message
              : "The dashboard server did not answer."
        toast("Could not save", message, "circle-exclamation-point")
      } finally {
        pending.current--
        if (!pending.current) load()
      }
    })
  }

  const save = (row: (typeof DEFAULT_ROWS_UI)[number], id: string): void => {
    saveValue(
      row.field,
      row.field === "rtkDefault" || row.field === "trim2Default" ? id === "on" : id,
      row.label,
      false,
    )
  }

  // The sync interval is one schedule for every agent, so it is saved without a host.
  const saveSync = (id: string): void => saveValue("codegraphSync", id, "CodeGraph sync", true)

  return (
    <div className="grid gap-5">
      {DEFAULT_ROWS_UI.map((row) => {
        if (row.field === "codegraphDefault" && NO_EXTENSION_HOSTS[host]) return null
        if (row.field === "trim2Default" && !supportsTrim2) return null
        const raw = current[row.field]
        const isBoolean = row.field === "rtkDefault" || row.field === "trim2Default"
        // Tokenfold stores "on"/"off" strings; boolean defaults use the same switch.
        const isToggle = isBoolean || row.field === "tokenfoldDefault"
        const value = String(raw ?? "off")
        const locked = !loaded
        if (isToggle) {
          return (
            <div key={row.field} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="m-0 text-[13px] font-semibold">
                  <span aria-hidden="true" className="mr-1.5">
                    {row.glyph}
                  </span>
                  {row.label}
                </p>
                <p className="mt-0.5 mb-0 text-xs text-dim">{row.hint}</p>
                {row.field === "trim2Default" && (
                  <p className="mt-0.5 mb-0 text-xs text-dim">
                    {trim2Stats
                      ? `${trim2Stats.bytesSaved.toLocaleString()} bytes saved · ${trim2Stats.calls.toLocaleString()} compressed results · ${trim2Stats.retrievals.toLocaleString()} successful retrievals`
                      : "Statistics unavailable"}{" "}
                    · Best-effort; collection starts with this version. Data → Reset clears these
                    totals.
                  </p>
                )}
              </div>
              <Switch
                size="sm"
                checked={isBoolean ? Boolean(raw) : value === "on"}
                onCheckedChange={(on: boolean) => save(row, on ? "on" : "off")}
                disabled={locked}
                aria-label={`${row.label} default for ${host}`}
              />
            </div>
          )
        }
        return (
          <div key={row.field} className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="m-0 text-[13px] font-semibold">
                <span aria-hidden="true" className="mr-1.5">
                  {row.glyph}
                </span>
                {row.label}
              </p>
              <p className="mt-0.5 mb-0 text-xs text-dim">{row.hint}</p>
            </div>
            <Select value={value} onValueChange={(v) => save(row, v ?? "off")} disabled={locked}>
              <SelectTrigger
                size="sm"
                className="w-[132px] shrink-0"
                aria-label={`${row.label} default for ${host}`}
              >
                {/* SelectValue needs children or it shows the raw value. */}
                <SelectValue placeholder="Off">
                  {row.options.find((o) => o.id === value)?.label ?? "Off"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {/* Custom is what the four modes say, never a level to pick. */}
                  {row.options.map((o) => (
                    <SelectItem key={o.id} value={o.id} disabled={o.id === "custom"}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        )
      })}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="m-0 text-[13px] font-semibold">
            <span aria-hidden="true" className="mr-1.5">
              🕸️
            </span>
            CodeGraph sync
          </p>
          <p className="mt-0.5 mb-0 text-xs text-dim">
            How the index follows file changes. Shared by every agent.
          </p>
        </div>
        <Select
          value={current.codegraphSync}
          onValueChange={(v) => saveSync(v ?? "live")}
          disabled={!loaded}
        >
          <SelectTrigger
            size="sm"
            className="w-[132px] shrink-0"
            aria-label="CodeGraph sync for every agent"
          >
            <SelectValue placeholder="Live (watcher)">
              {CODEGRAPH_SYNC_OPTIONS.find((o) => o.id === current.codegraphSync)?.label ??
                "Live (watcher)"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {CODEGRAPH_SYNC_OPTIONS.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <p className="mono m-0 text-[10px] text-dim">
        Rows left off inherit the shared default — only what you set here belongs to {host}.
        {supportsTrim2 && " Trim-2 has no shared default and is specific to this host."}
      </p>
    </div>
  )
}

/** Mode nodes open a side drawer: the level list, and the scope the level writes to. */
export function ModeDrawer({
  node,
  open,
  onOpenChange,
  modes,
  hostState,
  loaded,
  busy,
  onSet,
}: NodeSurfaceProps) {
  const [health, setHealth] = useState<HealthReport | null>(null)
  useEffect(() => {
    if (open) void fetchHealth().then(setHealth)
  }, [open])
  const key = (MODES.find((m) => m.key === node)?.key ?? "tokenfold") as keyof typeof PICKER
  const picker = PICKER[key]
  const installed = HOSTS.filter(
    (h) =>
      hostState.installed[h.id] !== false && (node !== "codegraph" || !NO_EXTENSION_HOSTS[h.id]),
  ).map((h) => h.id as HostId)
  const [scope, setScope] = useState<HostId | "all">("all")
  useEffect(() => {
    if (open) setScope("all")
  }, [open])
  const current = nodeValue(node, scope, modes)
  const picked = picker.options.some((option) => option.id === current) ? current : null
  // A scope without its own section inherits the shared value, so the row says so.
  const section =
    scope !== "all"
      ? ((modes?.hosts?.[scope] ?? {}) as Partial<Record<string, string | boolean>>)
      : undefined
  const inherited =
    modes !== null && section !== undefined && section[picker.field as "comboDefault"] === undefined

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent>
        <DrawerHeader className="border-b border-line pb-3.5 px-6 pt-4">
          <DrawerTitle>
            <SurfaceHeader
              node={node}
              version={loaded ? (health?.modes?.[node as "caveman"] ?? null) : null}
            />
          </DrawerTitle>
          <DrawerDescription className="text-[11px] leading-relaxed">
            {ABOUT[node] ?? ""}
          </DrawerDescription>
        </DrawerHeader>
        <div className="grid min-h-0 flex-1 content-start gap-1.5 overflow-y-auto px-6 py-4 pb-5">
          <div className="mb-1 flex items-center gap-2">
            <span className="mono text-[10px] tracking-[0.1em] text-dim uppercase">scope</span>
            <Select
              value={scope}
              onValueChange={(v) => setScope(v as HostId | "all")}
              disabled={!loaded}
            >
              <SelectTrigger
                size="sm"
                className="ml-auto w-[170px]"
                aria-label="Who this level applies to"
              >
                {/* SelectValue needs children or it shows the raw value. */}
                <SelectValue>
                  {scope === "all"
                    ? "All agents (shared)"
                    : `${HOSTS.find((x) => x.id === scope)?.label ?? scope} only`}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">All agents (shared)</SelectItem>
                  {installed.map((h) => (
                    <SelectItem key={h} value={h}>
                      {HOSTS.find((x) => x.id === h)?.label ?? h} only
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          {!loaded || modes === null ? (
            <div className="grid gap-1.5" aria-busy="true" aria-hidden="true">
              <Skeleton className="h-8 w-full rounded-md" />
              <Skeleton className="h-8 w-full rounded-md" />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5 [&>*:last-child:nth-child(odd)]:col-span-2">
              {picker.options.map((option) => (
                <LevelCard
                  key={option.id}
                  label={option.label}
                  hint={inherited && current === option.id ? "inherited" : undefined}
                  active={current === option.id}
                  disabled={busy !== null || option.id === "custom"}
                  onClick={() =>
                    onSet(
                      node,
                      picker.field,
                      picker.field === "rtkDefault" ? option.id === "on" : option.id,
                      scope === "all" ? undefined : scope,
                    )
                  }
                />
              ))}
            </div>
          )}
          <p className="mono m-0 mt-1 text-[9px] text-dim">
            {scope !== "all" ? `saves for ${scope} only` : "every agent reads this"}
            {picked ? ` · /${key} ${picked}` : ""}
          </p>
        </div>
      </DrawerContent>
    </Drawer>
  )
}

/** A host node opens the side drawer: install actions, then its own defaults rows. */
export function HostDrawer({
  node,
  open,
  onOpenChange,
  hostState,
  loaded,
  busy,
  onHostAction,
  onSaved,
}: NodeSurfaceProps) {
  const hostId = node.slice("host-".length) as HostId
  const host = HOSTS.find((h) => h.id === hostId)
  // Unread state is not "installed": the buttons wait instead of offering the wrong action.
  const installed = hostState.installed[hostId] === true
  const [running, setRunning] = useState<HostAction | null>(null)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (busy !== node) setRunning(null)
  }, [busy, node])
  useEffect(() => {
    if (open) setConfirming(false)
  }, [open, node])
  const start = (action: HostAction): void => {
    setRunning(action)
    onHostAction(node, action)
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent>
        <DrawerHeader className="border-b border-line pb-3.5 px-6 pt-4">
          <DrawerTitle>
            <span className="flex items-center gap-2">
              <AgentLogo host={hostId} className="size-4 shrink-0" />
              <span className="min-w-0 truncate">{host?.label ?? hostId}</span>
              {loaded ? (
                <span
                  className={cn(
                    "mono ml-auto shrink-0 rounded border px-1.5 py-0.5 text-[9px]",
                    installed ? "border-success/40 text-success" : "border-line text-dim",
                  )}
                >
                  {installed ? (versionOf(hostState.versions[hostId]) ?? "") : "not installed"}
                </span>
              ) : (
                <Skeleton className="ml-auto h-3.5 w-12 rounded" />
              )}
            </span>
          </DrawerTitle>
          <DrawerDescription className="text-[11px] leading-relaxed">
            {ABOUT[node] ?? ""}
          </DrawerDescription>
        </DrawerHeader>
        <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-6 py-4">
          {hostId === "omp" && (
            <Alert>
              <Icon name="circle-exclamation-point" className="size-4" />
              <AlertTitle>Tokenfold for OMP is session-only</AlertTitle>
              <AlertDescription>
                Turn on the shared Tokenfold default and a new OMP session uses a session-only
                transport to compress supported OpenAI Completions and Responses, Anthropic, Google
                and Codex payloads without replacing providers. Custom providers without payload
                events, Vertex, unsupported APIs, judgment and discovery or prewarm requests may
                bypass compression; response-dependent streaming features are limited. Permanent OMP
                routes stay disabled; any existing OMP proxy route remains configured and may send
                prompts and credentials to the wrong upstream, so restore its original endpoint.
              </AlertDescription>
            </Alert>
          )}
          {!loaded ? (
            <div className="grid gap-1.5" aria-busy="true" aria-hidden="true">
              <Skeleton className="h-8 w-full rounded-md" />
              <Skeleton className="h-8 w-full rounded-md" />
            </div>
          ) : installed ? (
            <div className="rounded-lg bg-track/40 p-4">
              <AgentModes key={hostId} host={hostId} onSaved={onSaved} />
            </div>
          ) : (
            <p className="m-0 text-[11px] leading-relaxed text-dim">
              Install writes the Tersio tree for this agent; its own defaults rows appear here once
              it runs.
            </p>
          )}
        </div>
        <DrawerFooter className="border-t border-line px-6 pb-4 pt-3.5">
          {!loaded ? (
            <div className="grid w-full gap-2" aria-busy="true" aria-hidden="true">
              <Skeleton className="h-8 w-full rounded-md" />
            </div>
          ) : (
            <div className={cn("grid w-full gap-2", installed && "grid-cols-2")}>
              {installed ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => start("update")}
                  className="w-full gap-1.5"
                >
                  {busy === node && running === "update" ? (
                    <Spinner className="size-3 text-accent" />
                  ) : (
                    <Icon name="circle-arrow-up" className="size-3.5" />
                  )}
                  Update
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => start("install")}
                  className="w-full gap-1.5"
                >
                  {busy === node && running === "install" ? (
                    <Spinner className="size-3 text-accent" />
                  ) : (
                    <Icon name="plus" className="size-3.5" />
                  )}
                  Install
                </Button>
              )}
              {installed ? (
                confirming ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy !== null}
                    onClick={() => start("uninstall")}
                    className="w-full gap-1.5"
                  >
                    {busy === node && running === "uninstall" ? (
                      <Spinner className="size-3" />
                    ) : (
                      <Icon name="trash" className="size-3.5" />
                    )}
                    Confirm uninstall
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => setConfirming(true)}
                    className="w-full gap-1.5 text-dim"
                  >
                    <Icon name="trash" className="size-3.5" />
                    Uninstall
                  </Button>
                )
              ) : null}
            </div>
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

/** The footer under a vendor drawer: check the release feed, update, or remove the binary. */
export function VendorFooter({
  tool,
  source,
  open,
  installed,
  loaded,
  onAfter,
}: {
  tool: "tokenfold" | "rtk"
  source: "Tokenfold" | "RTK"
  open: boolean
  installed: boolean
  /** False while health is still unread, so the footer never offers an action on a guess. */
  loaded: boolean
  onAfter: () => void
}) {
  const toast = useToast()
  const [phase, setPhase] = useState<"idle" | "checking" | "update" | "confirm-uninstall" | "busy">(
    "idle",
  )
  const [busyLabel, setBusyLabel] = useState("")
  const [row, setRow] = useState<VendorRow | null>(null)
  useEffect(() => {
    if (!open) {
      setPhase("idle")
      setRow(null)
    }
  }, [open])
  const busy = phase === "busy"
  const updateReady = phase === "update"
  const confirming = phase === "confirm-uninstall"
  const dots = <Spinner aria-hidden="true" className="size-3.5" />
  // A declaration, so the effect below can call it without a dependency-order problem.
  async function check(silent = false): Promise<void> {
    setPhase("checking")
    const found = await checkVendor(source)
    setRow(found)
    setPhase(found?.upstream && found.pin !== found.upstream ? "update" : "idle")
    // The answer reads as a toast, so a silent check leaves the footer to speak for itself.
    if (silent) return
    if (found?.pin)
      toast(
        `${source} ${found.pin}`,
        found.upstream && found.upstream !== found.pin ? `latest ${found.upstream}` : "up to date",
        "check",
      )
    else
      toast(
        `${source} is not installed`,
        "Install it from the footer below.",
        "circle-exclamation-point",
      )
  }

  // Opening the drawer checks the feed once, so an available update is a button rather than a hunt.
  useEffect(() => {
    if (open) void check(true)
  }, [open])
  const runVendor = async (action: "update" | "uninstall"): Promise<void> => {
    setBusyLabel(
      action === "uninstall"
        ? `Uninstalling ${tool}`
        : installed
          ? `Updating ${tool}`
          : `Installing ${tool}`,
    )
    setPhase("busy")
    const result = await postVendorAction(tool, action)
    if (!result?.ok) {
      toast(
        result?.error ?? "the dashboard server did not answer",
        "Nothing changed.",
        "circle-exclamation-point",
      )
      setPhase("idle")
      return
    }
    toast(result.detail, "Runs in the background.", "check")
    // The job is detached, so the bar rides a health poll: it ends when the binary state flips.
    const key = tool === "tokenfold" ? "tokenfold" : "rtk"
    const wasVersion = row?.pin ?? null
    // uv tool upgrade downloads and relinks, so give it longer than a version flip usually takes.
    for (let tick = 0; tick < 90; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const report = await fetchHealth()
      const state = report?.[key]
      if (!state) continue
      if (action === "uninstall" && !state.present) break
      if (action === "update" && state.present && state.version !== wasVersion) break
    }
    setPhase("idle")
    setRow(null)
    onAfter()
  }
  const updateLabel = row?.upstream ? `Update to ${row.upstream}` : "Update"
  // Health unread: the count is unknown, so the footer waits instead of offering an action on a guess.
  if (!loaded) {
    return (
      <DrawerFooter className="border-t border-line px-6 pb-4 pt-3.5">
        <div className="grid w-full gap-2" aria-busy="true" aria-hidden="true">
          <Skeleton className="h-8 w-full rounded-md" />
          <Skeleton className="h-3 w-3/4 rounded" />
        </div>
      </DrawerFooter>
    )
  }
  // rtk owns its binary: this footer reports what upstream ships and never replaces it.
  if (tool === "rtk") {
    return (
      <DrawerFooter className="border-t border-line px-6 pb-4 pt-3.5">
        <div className="grid w-full gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={phase === "checking"}
            onClick={() => void check()}
            className="w-full gap-1.5"
          >
            {phase === "checking" ? "Checking" : row ? "Check again" : "Check for updates"}
            {phase === "checking" ? dots : <Icon name="refresh-cw" className="size-3.5" />}
          </Button>
          <p className="mb-0 mt-0 text-[11px] leading-4 text-dim">
            rtk is its own install. Update it with rtk&apos;s installer; Tersio only binds it into
            this agent.
          </p>
        </div>
      </DrawerFooter>
    )
  }
  return (
    <DrawerFooter className="border-t border-line px-6 pb-4 pt-3.5">
      {phase === "busy" ? <Progress value={null} className="w-full" /> : null}
      <div className="grid w-full grid-cols-2 gap-2">
        {installed ? (
          updateReady ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void runVendor("update")}
              className="w-full gap-1.5 border-accent/40 text-accent"
            >
              {busy ? busyLabel : updateLabel}
              {busy ? dots : <Icon name="circle-arrow-up" className="size-3.5" />}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || phase === "confirm-uninstall"}
              onClick={() => void check()}
              className="w-full gap-1.5"
            >
              {phase === "checking" ? "Checking" : row ? "Check again" : "Check for updates"}
              {phase === "checking" ? dots : <Icon name="refresh-cw" className="size-3.5" />}
            </Button>
          )
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void runVendor("update")}
            className="w-full gap-1.5"
          >
            {busy ? busyLabel : "Install"}
            {busy ? dots : <Icon name="plus" className="size-3.5" />}
          </Button>
        )}
        {confirming ? (
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void runVendor("uninstall")}
            className="w-full gap-1.5"
          >
            {busy ? busyLabel : "Confirm uninstall"}
            {busy ? dots : <Icon name="trash" className="size-3.5" />}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !installed}
            onClick={() => {
              setPhase("confirm-uninstall")
              setRow(null)
            }}
            className="w-full gap-1.5 text-dim"
          >
            <Icon name="trash" className="size-3.5" />
            Uninstall
          </Button>
        )}
      </div>
    </DrawerFooter>
  )
}

function VersionPill({ version }: { version: string | null }) {
  if (!version) return null
  return (
    <span className="mono ml-auto shrink-0 rounded border border-success/40 px-1.5 py-0.5 text-[9px] text-success">
      {version}
    </span>
  )
}

/** The plain-language announcement a switch flip makes: the route changed, not how tokenfold did it. */
/** Which install option this agent uses: tokenfold's own config block, or an endpoint swap Tersio owns. */
function routeKind(target: { durable?: boolean }): string {
  return target.durable ? "durable" : "routed"
}

export function routeNotice(
  target: { label?: string; durable?: boolean } | undefined,
  name: string,
  on: boolean,
): { title: string; desc: string } {
  const label = target?.label ?? name
  if (!on) {
    if (target?.durable)
      return {
        title: `${label} no longer has tokenfold built in.`,
        desc: "Its integration is undone.",
      }
    return {
      title: `${label} no longer starts through tokenfold.`,
      desc: "It launches the way it did before.",
    }
  }
  if (target?.durable)
    return { title: `${label} has tokenfold built in now.`, desc: "It stays on across restarts." }
  return { title: `${label} starts through tokenfold now.`, desc: "Its next session picks it up." }
}

/** The tokenfold node opens the route drawer: one switch per agent, pointing it at the local proxy. */
export function TokenfoldDrawer({
  open,
  onOpenChange,
  modes,
  hostState,
  loaded,
  busy,
  onSet,
  onHostAction,
  onSaved,
}: Omit<NodeSurfaceProps, "node">) {
  const toast = useToast()
  const [routes, setRoutes] = useState<Array<TokenfoldRouteTarget> | null>(null)
  const [endpoint, setEndpoint] = useState<string | null>(null)
  const [port, setPort] = useState<number | null>(null)
  const [sessionBridgePort, setSessionBridgePort] = useState<number | null>(null)
  const [litellm, setLitellm] = useState<LitellmCompressionState | null>(null)
  const [health, setHealth] = useState<HealthReport | null>(null)
  const [routeBusy, setRouteBusy] = useState<string | null>(null)
  // The installer updates the parent's host state, so a finished install re-reads the rows.
  const hostKey = HOSTS.map(
    (host) =>
      `${host.id}:${hostState.installed[host.id] === true}:${hostState.present[host.id] === true}`,
  ).join(",")
  const tokenfoldInstalled = health?.tokenfold?.present ?? false
  // The drawer re-reads health on open, so its own read is what the header and footer wait for.
  const ready = loaded && health !== null
  const picker = PICKER.tokenfold
  const current = nodeValue("tokenfold", "all", modes)

  const readRoutes = (): void => {
    void fetchRoutes().then((state) => {
      setRoutes(state?.targets ?? null)
      setEndpoint(state?.endpoint ?? null)
      setPort(state?.port ?? null)
      setSessionBridgePort(state?.sessionBridgePort ?? null)
      setLitellm(state?.litellm ?? null)
    })
  }

  useEffect(() => {
    if (!open) return
    readRoutes()
    void fetchHealth().then(setHealth)
  }, [open, hostKey])

  /** One switch flip: the server points the agent at the proxy and reports what it wrote. */
  const toggleRoute = (name: string, on: boolean): void => {
    setRouteBusy(name)
    const notice = routeNotice(
      routes?.find((entry) => entry.name === name),
      name,
      on,
    )
    void postRoute(name, on)
      .then((result) => {
        if (result?.ok) toast(notice.title, notice.desc, "check")
        else
          toast(
            "The switch did not change.",
            result?.error ?? "The dashboard server did not answer.",
            "circle-exclamation-point",
          )
      })
      .catch(() =>
        toast(
          "The switch did not change.",
          "The dashboard server did not answer.",
          "circle-exclamation-point",
        ),
      )
      .finally(() => {
        setRouteBusy(null)
        readRoutes()
      })
  }

  const renderRow = (target: TokenfoldRouteTarget) => {
    const on = target.routed
    // OMP never takes a durable route (its upstream cannot be verified before sending), so the
    // row states what actually compresses it: the session gateway the shared default starts.
    const sessionOnly =
      target.name === "omp" &&
      !on &&
      tokenfoldInstalled &&
      nodeValue("tokenfold", "omp", modes) === "on"
    // The badge reads OMP's own section, which can disagree with the shared switch below; every
    // string names the section that decided, so it never points at a control that changes nothing.
    // `inherit` is a stored value the shared switch owns, so it is not an OMP override.
    const storedOverride = target.name === "omp" ? modes?.hosts?.omp?.tokenfoldDefault : undefined
    const ompOverride = storedOverride === "inherit" ? undefined : storedOverride
    const ompSource = ompOverride === undefined ? "The shared session default" : "OMP's own default"
    const ompFix = !tokenfoldInstalled
      ? "Install Tokenfold first: it is not on PATH, so no session compresses."
      : ompOverride === undefined
        ? "Turn on Default for new sessions below, or run /tokenfold on in a session."
        : "Change it with the Tokenfold row in Oh My Pi's own drawer, or: tersio modes tokenfold on --host omp"
    const canRestoreOmp = target.name === "omp" && on
    const present = target.agentPresent !== false
    const installed = target.agentInstalled === true
    return (
      <div
        key={target.name}
        className={cn(
          "flex items-center gap-2.5 rounded-md border px-2.5 py-1.5 transition-colors",
          on ? "border-success/30 bg-success/5" : "border-line",
        )}
      >
        <AgentLogo host={target.name as "omp"} className="size-3.5 shrink-0" />
        <span
          className={cn("mono min-w-0 flex-1 truncate text-[11px]", on ? "text-ink" : "text-dim")}
        >
          {target.label}
        </span>
        {!present ? (
          <span className="mono shrink-0 rounded border border-line px-1.5 py-0.5 text-[9px] text-dim">
            not installed
          </span>
        ) : !installed ? (
          <span className="mono shrink-0 rounded border border-warn-border bg-warn-soft px-1.5 py-0.5 text-[9px] text-warn-text">
            Tersio missing
          </span>
        ) : (
          <span
            className={cn(
              "mono shrink-0 rounded border px-1.5 py-0.5 text-[9px]",
              on ? "border-success/40 text-success" : "border-line text-dim",
            )}
            title={
              sessionOnly
                ? `OMP never takes a durable route: its upstream cannot be verified before sending. ${ompSource} compresses its payloads in-session.`
                : !on && target.name === "omp"
                  ? `${ompSource} is off, so a new OMP session starts uncompressed. ${ompFix}`
                  : target.detail
            }
          >
            {on ? routeKind(target) : sessionOnly ? "session only" : "off"}
          </span>
        )}
        {present && !installed && !canRestoreOmp ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={() => onHostAction(`host-${target.name}` as NodeId, "install")}
            className="h-6 shrink-0 gap-1 px-1.5 text-[10px]"
          >
            {busy === `host-${target.name}` ? (
              <Spinner className="size-3" />
            ) : (
              <Icon name="plus" className="size-3" />
            )}
            Install
          </Button>
        ) : !canRestoreOmp && (target.name === "omp" || !present) ? null : (
          // OMP has no durable route, so its row carries no switch; a routed install keeps
          // this one, because switching off is the only way back from the dashboard.
          <Switch
            size="sm"
            checked={on}
            disabled={routeBusy !== null || (!tokenfoldInstalled && !canRestoreOmp)}
            onCheckedChange={(next: boolean) => toggleRoute(target.name, next)}
            aria-label={"Route " + target.label + " through tokenfold"}
          />
        )}
      </div>
    )
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent>
        <DrawerHeader className="border-b border-line pb-3.5 px-6 pt-4">
          <DrawerTitle>
            <span className="flex items-center gap-2">
              <span aria-hidden="true" className="text-[13px] leading-none">
                🍃
              </span>
              <span className="min-w-0 truncate">tokenfold</span>
              {ready ? (
                <VersionPill version={health?.tokenfold?.version ?? null} />
              ) : (
                <Skeleton className="ml-auto h-3.5 w-12 rounded" />
              )}
            </span>
          </DrawerTitle>
          <DrawerDescription className="text-[11px] leading-relaxed">
            {ABOUT.tokenfold}
          </DrawerDescription>
        </DrawerHeader>
        <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-6 py-4 pb-5">
          <div className="grid gap-1.5">
            <p className="flex items-center gap-1.5 text-[13px] font-semibold">
              <Icon name="package" className="size-3.5 text-dim" /> Supported agents
              <span className="mono ml-auto shrink-0 rounded border border-accent/40 px-1.5 py-0.5 text-[9px] text-accent">
                recommended
              </span>
            </p>
            <p className="m-0 text-[10px] leading-relaxed text-dim">
              Only Tersio agents appear here. A switch points that agent&apos;s provider endpoint at
              the local proxy and keeps it there across restarts; switching off puts the old URL
              back. OMP has no route switch: its compression comes from the default below, and a
              leftover OMP route can only be restored. "Tersio missing" means the agent is on this
              machine but its Tersio tree is not; Install writes it.
            </p>
            {routes === null ? (
              <Skeleton className="h-8 w-full rounded-md" />
            ) : routes.length > 0 ? (
              <div className="grid gap-1">{routes.map((target) => renderRow(target))}</div>
            ) : (
              <p className="mono m-0 rounded-lg border border-dashed border-line px-2.5 py-2 text-[10px] text-dim">
                No supported agent was detected on this machine.
              </p>
            )}
            {endpoint ? (
              <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-track/40 px-2.5 py-2 text-[10px] leading-relaxed text-dim">
                {port !== null ? (
                  <span>
                    Proxy port <span className="mono text-ink">{port}</span>
                  </span>
                ) : null}
                {port !== null && sessionBridgePort && sessionBridgePort !== port ? (
                  <span className="text-dim">
                    · OMP session bridge, while a session runs,{" "}
                    <span className="mono text-ink">{sessionBridgePort}</span>
                  </span>
                ) : null}
                <span className="mono text-dim">{endpoint}v1</span>
              </p>
            ) : null}
            {litellm && (litellm.policy !== "local" || litellm.enabled) ? (
              <p className="m-0 rounded-lg border border-line bg-track/40 px-2.5 py-2 text-[10px] leading-relaxed text-dim">
                {/* Native models are never governed by this switch, so the line names LiteLLM models only. */}
                LiteLLM models:{" "}
                {litellm.policy === "gateway"
                  ? !litellm.enabled
                    ? "fail closed unless an external gateway answers (no managed stack is enabled)"
                    : litellm.gatewayUp === false || litellm.compressorUp === false
                      ? "fail closed: the policy is gateway but the stack is not answering"
                      : "compressed by the gateway guardrail"
                  : litellm.policy === "off"
                    ? "not compressed"
                    : litellm.gatewayUp && litellm.compressorUp
                      ? "compressed in-session by Tersio and again by the running guardrail — set policy gateway, or stop the stack"
                      : "compressed in-session by Tersio"}
                {litellm.enabled ? (
                  <span className="mono">
                    {" "}
                    &middot; gateway {litellm.gatewayUp ? "up" : "down"}, compressor{" "}
                    {litellm.compressorUp ? "up" : "down"}
                  </span>
                ) : null}
              </p>
            ) : null}
            {routes?.some((target) => !target.durable) && endpoint ? (
              <p className="m-0 rounded-lg border border-line bg-track/40 px-2.5 py-2 text-[10px] leading-relaxed text-dim">
                {/* Named from the routes, so a host that keeps tokenfold's own block never reads as an endpoint swap. */}
                {routes
                  .filter((target) => !target.durable)
                  .map((target) => target.label)
                  .join(", ")}{" "}
                swap their provider endpoint for the proxy above. The switch saves the old endpoint
                and restores it.
              </p>
            ) : null}

            <p className="m-0 text-[13px] font-semibold">Shared session default</p>
            <p className="m-0 text-[10px] leading-relaxed text-dim">
              This is a default, not the current session state. {OMP_SESSION_ONLY_DISCLOSURE}
            </p>
            {health === null ? (
              <Skeleton className="h-8 w-full rounded-md" />
            ) : !tokenfoldInstalled ? (
              <NotInstalledNote tool="tokenfold" />
            ) : modes === null ? (
              <Skeleton className="h-8 w-full rounded-md" />
            ) : (
              <ToggleRow
                title="Default for new sessions"
                hint="Tool outputs and history compress below the shell when routed; Tersio tracks the savings."
                checked={current === "on"}
                disabled={busy !== null}
                onCheckedChange={(on: boolean) => {
                  onSet("tokenfold", picker.field, on ? "on" : "off")
                  onSaved()
                }}
              />
            )}
          </div>
        </div>
        <VendorFooter
          tool="tokenfold"
          source="Tokenfold"
          open={open}
          installed={tokenfoldInstalled}
          loaded={ready}
          onAfter={() => void fetchHealth().then(setHealth)}
        />
      </DrawerContent>
    </Drawer>
  )
}

/** The rtk node opens its own drawer: the on/off default plus the vendor release footer. */
export function RtkDrawer({
  open,
  onOpenChange,
  modes,
  loaded,
  busy,
  onSet,
  onSaved,
}: Omit<NodeSurfaceProps, "node" | "hostState" | "onHostAction">) {
  const [health, setHealth] = useState<HealthReport | null>(null)
  useEffect(() => {
    if (!open) return
    void fetchHealth().then(setHealth)
  }, [open])
  const rtkInstalled = health?.rtk?.present ?? false
  // Same rule as tokenfold: this drawer's own health read decides when its header and footer are real.
  const ready = loaded && health !== null
  const picker = PICKER.rtk
  const current = nodeValue("rtk", "all", modes)
  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent>
        <DrawerHeader className="border-b border-line pb-3.5 px-6 pt-4">
          <DrawerTitle>
            <span className="flex items-center gap-2">
              <span aria-hidden="true" className="text-[13px] leading-none">
                🗜️
              </span>
              <span className="min-w-0 truncate">rtk</span>
              {ready ? (
                <VersionPill version={health?.rtk?.version ?? null} />
              ) : (
                <Skeleton className="ml-auto h-3.5 w-12 rounded" />
              )}
            </span>
          </DrawerTitle>
          <DrawerDescription className="text-[11px] leading-relaxed">
            {ABOUT.rtk ?? ""}
          </DrawerDescription>
        </DrawerHeader>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-6 py-4 pb-5">
          {health === null ? (
            <Skeleton className="h-8 w-full rounded-md" />
          ) : !rtkInstalled ? (
            <NotInstalledNote tool="rtk" />
          ) : (
            <div className="grid gap-1.5">
              <p className="m-0 text-[13px] font-semibold">Session default</p>
              {modes === null ? (
                <Skeleton className="h-8 w-full rounded-md" />
              ) : (
                <ToggleRow
                  title="Rewrite Bash calls through rtk"
                  hint="Eligible shell calls are rewritten and their output condensed before the model sees it."
                  checked={current === "on"}
                  disabled={busy !== null}
                  onCheckedChange={(on: boolean) => {
                    onSet("rtk", picker.field, on)
                    onSaved()
                  }}
                />
              )}
            </div>
          )}
        </div>
        <VendorFooter
          tool="rtk"
          source="RTK"
          open={open}
          installed={rtkInstalled}
          loaded={ready}
          onAfter={() => void fetchHealth().then(setHealth)}
        />
      </DrawerContent>
    </Drawer>
  )
}

/** The add-agent picker: installed harnesses first, then installable ones, then everything unavailable. */
export function AddAgentDialog({
  open,
  onOpenChange,
  hostState,
  loaded,
  busy,
  onInstall,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  hostState: HostState
  /** False while the page still reads its first state, so no row offers Install on a guess. */
  loaded: boolean
  busy: NodeId | null
  onInstall: (host: HostId) => void
}) {
  const [expanded, setExpanded] = useState<"installed" | "detected" | "unavailable" | null>(
    "installed",
  )
  // A harness counts as installed only when Tersio's tree is there too; detected-but-absent gets its own fold.
  const linked = HOSTS.filter(
    (host) => hostState.present[host.id] !== false && hostState.installed[host.id] === true,
  )
  const detected = HOSTS.filter(
    (host) => hostState.present[host.id] !== false && hostState.installed[host.id] !== true,
  )
  const absent = HOSTS.filter((host) => hostState.present[host.id] === false)
  // Opening the dialog always lands on the first group that has a row, so an empty fold never opens.
  useEffect(() => {
    if (!open) return
    setExpanded(
      linked.length > 0
        ? "installed"
        : detected.length > 0
          ? "detected"
          : absent.length > 0
            ? "unavailable"
            : null,
    )
  }, [open, linked.length, detected.length, absent.length])
  const row = (host: (typeof HOSTS)[number]) => {
    const isPresent = hostState.present[host.id] !== false
    // Tersio's tree is what makes a host usable here, so a detected harness without it offers Install.
    const linked = hostState.installed[host.id] === true
    const installing = busy === `host-${host.id}`
    return (
      <div
        key={host.id}
        aria-disabled={!isPresent}
        className={cn(
          "flex items-center gap-2 rounded-lg border px-2.5 py-2",
          isPresent ? "border-line" : "border-dashed border-line opacity-55",
        )}
      >
        <AgentLogo
          host={host.id as "omp"}
          className={cn("size-4 shrink-0", !isPresent && "grayscale")}
        />
        <span className="min-w-0 flex-1 truncate text-[12px]">{host.label}</span>
        {isPresent && !linked ? (
          <span className="mono shrink-0 text-[9px] text-dim">
            {versionOf(hostState.versions[host.id]) ?? ""}
          </span>
        ) : null}
        {!loaded ? (
          <Skeleton className="h-5 w-16 shrink-0 rounded" />
        ) : linked ? (
          <span className="mono flex shrink-0 items-center gap-1 rounded border border-success/40 px-1.5 py-0.5 text-[9px] text-success">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
            {versionOf(hostState.versions[host.id]) ?? "installed"}
          </span>
        ) : isPresent ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={() => onInstall(host.id)}
            className="h-6 shrink-0 gap-1 px-1.5 text-[10px]"
          >
            {installing ? <Spinner className="size-3" /> : <Icon name="plus" className="size-3" />}
            Add Agent
          </Button>
        ) : (
          <span className="mono flex shrink-0 items-center gap-1 rounded border border-line px-1.5 py-0.5 text-[9px] text-dim">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-dim" />
            not installed
          </span>
        )}
      </div>
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon name="user-plus" className="size-4 text-dim" />
            Add an agent
          </DialogTitle>
          <DialogDescription className="text-[11px] leading-relaxed">
            The agents installed on this machine open first; installable ones follow, and
            unavailable agents stay folded.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {linked.length > 0 ? (
            <details
              className="group rounded-xl border border-line"
              open={expanded === "installed"}
              onToggle={(e) => {
                if ((e.target as HTMLDetailsElement).open) setExpanded("installed")
              }}
            >
              <summary className="mono flex cursor-pointer list-none items-center gap-2 pl-2.5 pr-5 py-2 text-[11px] font-semibold text-ink transition-colors hover:text-accent">
                <Icon
                  name="chevron-right"
                  className="size-3 shrink-0 transition-transform group-open:rotate-90"
                />
                Installed on this machine
                <span className="mono ml-auto shrink-0 rounded border border-success/40 px-1.5 py-0.5 text-[9px] text-success">
                  {linked.length}
                </span>
              </summary>
              <div className="grid gap-1 px-2.5 pb-2">{linked.map(row)}</div>
            </details>
          ) : null}
          {detected.length > 0 ? (
            <details
              className="group rounded-xl border border-dashed border-line"
              open={expanded === "detected"}
              onToggle={(e) => {
                if ((e.target as HTMLDetailsElement).open) setExpanded("detected")
              }}
            >
              <summary className="mono flex cursor-pointer list-none items-center gap-2 pl-2.5 pr-5 py-2 text-[11px] font-semibold text-dim transition-colors hover:text-ink">
                <Icon
                  name="chevron-right"
                  className="size-3 shrink-0 transition-transform group-open:rotate-90"
                />
                Detected, not added
                <span className="mono ml-auto shrink-0 rounded border border-line px-1.5 py-0.5 text-[9px] text-dim">
                  {detected.length}
                </span>
              </summary>
              <div className="grid gap-1 px-2.5 pb-2">{detected.map(row)}</div>
            </details>
          ) : null}
          {absent.length > 0 ? (
            <details
              className="group rounded-xl border border-dashed border-line"
              open={expanded === "unavailable"}
              onToggle={(e) => {
                if ((e.target as HTMLDetailsElement).open) setExpanded("unavailable")
              }}
            >
              <summary className="mono flex cursor-pointer list-none items-center gap-2 pl-2.5 pr-5 py-2 text-[11px] font-semibold text-dim transition-colors hover:text-ink">
                <Icon
                  name="chevron-right"
                  className="size-3 shrink-0 transition-transform group-open:rotate-90"
                />
                Unavailable
                <span className="mono ml-auto shrink-0 rounded border border-line px-1.5 py-0.5 text-[9px] text-dim">
                  {absent.length}
                </span>
              </summary>
              <div className="grid gap-1 px-2.5 pb-2">{absent.map(row)}</div>
            </details>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}
