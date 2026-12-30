// Requests: the range in six figures, then the request log with a search and a status filter.
import {useMemo, useState} from "react"
import type {Column} from "@/components/charts"
import {
    AgentCell,
    Card,
    ModelCell,
    Page,
    PagedTable,
    PageHeader,
    SearchInput,
    Segmented,
    Stat,
    StatGrid,
} from "@/components/charts"
import {EmptyState} from "@/components/common"
import {fmt, fmtMs, fmtShort, hostName, pct, projectLabel, relAge, runStatusOf, whenStamp,} from "@/lib/format"
import type {AgentRequestRow, AgentStats} from "@/lib/data"

type RowStatus = "completed" | "aborted" | "failed"
type StatusFilter = "all" | RowStatus

const STATUS_LABEL: Record<RowStatus, string> = {
  completed: "OK",
  aborted: "Aborted",
  failed: "Failed",
}
const STATUS_TONE: Record<RowStatus, string> = {
  completed: "var(--accent)",
  aborted: "var(--warn-border)",
  failed: "var(--danger)",
}

/** The reference window phrases, so the page copy reads like the one it mirrors. */
const WINDOW: Record<AgentStats["range"], string> = {
  "1h": "the last hour",
  "24h": "the last 24 hours",
  "7d": "the last 7 days",
  "30d": "the last 30 days",
  "90d": "the last 90 days",
  all: "all time",
}

/** Only `error` is a failure; `aborted` still ran, so it keeps its own bucket. */
function rowStatus(row: AgentRequestRow): RowStatus {
  const st = runStatusOf(row.stopReason)
  return st === "error" ? "failed" : st
}

export function RequestsPage({
  agent,
  money,
  offset,
  onOffset,
  onOpenRequest,
}: {
  agent: AgentStats
  money: (v: number) => string
  /** How many rows back from the newest the server started this payload. */
  offset: number
  /** Paging into the range, in row-sized steps. */
  onOffset: (offset: number) => void
  onOpenRequest: (row: AgentRequestRow) => void
}) {
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState<StatusFilter>("all")
  const windowLabel = WINDOW[agent.range]
  const stats = agent.requestStats
  const rows = agent.recent
  // `shipped` is the page this payload covers. Anything older is one fetch away, not lost.
  const step = Math.max(1, stats.shipped)
  const older = offset + step < stats.requests

  const counts = useMemo(() => {
    const next: Record<StatusFilter, number> = {
      all: rows.length,
      completed: 0,
      aborted: 0,
      failed: 0,
    }
    for (const row of rows) next[rowStatus(row)]++
    return next
  }, [rows])

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return rows.filter(
      (row) =>
        (status === "all" || rowStatus(row) === status) &&
        (needle === "" ||
          row.model.toLowerCase().includes(needle) ||
          row.provider.toLowerCase().includes(needle) ||
          row.project.toLowerCase().includes(needle) ||
          hostName(row.host).toLowerCase().includes(needle) ||
          (row.errorMessage ?? "").toLowerCase().includes(needle)),
    )
  }, [rows, search, status])

  const statusOptions: ReadonlyArray<{ value: StatusFilter; label: string }> = (
    ["all", "completed", "aborted", "failed"] as const
  ).map((value) => ({
    value,
    label: `${value === "all" ? "All" : STATUS_LABEL[value]} ${fmtShort(counts[value])}`,
  }))

  const oldest = rows.length > 0 ? Math.min(...rows.map((row) => row.ts)) : null

  return (
    <Page>
      <PageHeader
        title="Requests"
        description={`Every model call in ${windowLabel}, newest first. Open a row for its full payload.`}
      />

      <StatGrid cols={6}>
        <Stat
          label="Requests"
          value={fmt(stats.requests)}
          hint={stats.oldest === null ? `none in ${windowLabel}` : `since ${relAge(stats.oldest)}`}
        />
        <Stat
          label="Failed"
          value={fmt(stats.failed)}
          hint={`${stats.requests > 0 ? pct(stats.failed / stats.requests) : "–"} · ${fmt(stats.aborted)} aborted`}
        />
        <Stat
          label="Tokens"
          title="Total tokens across every request in this window"
          value={fmtShort(stats.tokens)}
          hint={
            stats.shipped < stats.requests
              ? `across all ${fmt(stats.requests)} requests`
              : undefined
          }
        />
        <Stat
          label="API-equivalent cost"
          title="What these requests would cost at public API rates"
          value={money(stats.costUsd)}
          hint={stats.unpriced > 0 ? `${fmt(stats.unpriced)} unpriced` : undefined}
        />
        <Stat
          label="Median duration"
          value={fmtMs(stats.medianDurationMs)}
          hint={
            stats.shipped < stats.requests
              ? `p95 ${fmtMs(stats.p95DurationMs)} · over the ${fmtShort(stats.shipped)} rows below`
              : `p95 ${fmtMs(stats.p95DurationMs)}`
          }
        />
        <Stat
          label="Median TTFT"
          title="Time to first token"
          value={fmtMs(stats.medianTtftMs)}
          hint={stats.shipped < stats.requests ? "over the rows below" : undefined}
        />
      </StatGrid>

      <Card
        title="Request log"
        icon="list"
        description={`${fmt(filtered.length)} of ${fmt(stats.requests)} requests in ${windowLabel}`}
        actions={
          <>
            <SearchInput
              label="Search requests"
              value={search}
              onChange={setSearch}
              placeholder="Model, provider or project"
            />
            <Segmented label="Status" value={status} options={statusOptions} onChange={setStatus} />
          </>
        }
        flush
      >
        <PagedTable
          columns={buildRequestColumns(money)}
          rows={filtered}
          rowKey={(row) => `${row.sessionFile}:${row.entryId}`}
          onRowClick={onOpenRequest}
          initialSort={{ key: "time", dir: "desc" }}
          perPage={25}
          ariaLabel="Request log"
          empty={
            <EmptyState
              icon="circle-slash"
              title={
                stats.requests === 0
                  ? `No requests in ${windowLabel}`
                  : filtered.length === 0
                    ? "No requests match"
                    : "Nothing left this way"
              }
              desc={
                stats.requests === 0
                  ? "Nothing was recorded in this window."
                  : filtered.length === 0
                    ? "Clear the search or status filter."
                    : `This page starts ${fmtShort(offset)} rows back. Go back toward the newest requests.`
              }
            />
          }
        />
        <div className="mono flex items-center justify-between border-t border-line px-3.5 py-2.5 text-[11px] text-dim">
          <span>
            {rows.length > 0
              ? `${fmt(rows.length)} rows · ${fmtShort(offset)}–${fmtShort(offset + rows.length)} of ${fmt(stats.requests)} · back to ${whenStamp(oldest ?? 0)}`
              : `0 rows · ${fmtShort(offset)} of ${fmt(stats.requests)}`}
          </span>
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 enabled:hover:bg-track disabled:opacity-40"
              disabled={offset === 0}
              onClick={() => onOffset(0)}
            >
              Newest
            </button>
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 enabled:hover:bg-track disabled:opacity-40"
              disabled={!older}
              onClick={() => onOffset(offset + step)}
            >
              Older
            </button>
          </span>
        </div>
      </Card>
    </Page>
  )
}

function buildRequestColumns(money: (v: number) => string): Array<Column<AgentRequestRow>> {
  return [
    {
      key: "model",
      header: "Model",
      sort: (row) => row.model,
      render: (row) => <ModelCell model={row.model} provider={row.provider} />,
    },
    {
      key: "agent",
      header: "Agent",
      sort: (row) => row.host,
      render: (row) => <AgentCell host={row.host} />,
    },
    {
      key: "time",
      header: "When",
      sort: (row) => row.ts,
      render: (row) => (
        <span className="text-dim" title={whenStamp(row.ts)}>
          {relAge(row.ts)}
        </span>
      ),
    },
    {
      key: "project",
      header: "Project",
      sort: (row) => row.project,
      render: (row) => (
        <span className="mono block max-w-[180px] truncate text-dim" title={row.project}>
          {projectLabel(row.project)}
        </span>
      ),
    },
    {
      key: "input",
      header: "Input",
      title: "Uncached input tokens",
      align: "right",
      sort: (row) => row.input,
      render: (row) => fmtShort(row.input),
    },
    {
      key: "cache",
      header: "Cache read",
      title: "Cache read tokens (hover a cell for cache writes)",
      align: "right",
      sort: (row) => row.cacheRead,
      render: (row) => (
        <span title={`Cache write: ${fmt(row.cacheWrite)}`}>{fmtShort(row.cacheRead)}</span>
      ),
    },
    {
      key: "output",
      header: "Output",
      align: "right",
      sort: (row) => row.output,
      render: (row) => fmtShort(row.output),
    },
    {
      key: "baseline",
      header: "Without cache reads",
      title:
        "API-equivalent cost with cached input billed at the full input rate; output and cache writes are unchanged",
      align: "right",
      sort: (row) => row.unoptimizedCost ?? -1,
      render: (row) => (row.unoptimizedCost == null ? "n/a" : money(row.unoptimizedCost)),
    },
    {
      key: "cost",
      header: "Cost",
      title: "Recorded API-equivalent estimate, not an invoice",
      align: "right",
      sort: (row) => row.costUsd,
      render: (row) => money(row.costUsd),
    },
    {
      key: "saved",
      header: "Saved",
      title: "Cache-read savings only. Per-request Tokenfold savings are not recorded.",
      align: "right",
      sort: (row) => row.savedCost ?? -1,
      render: (row) =>
        row.savedCost == null || row.unoptimizedCost == null ? (
          "n/a"
        ) : (
          <span className="mono whitespace-nowrap">
            {money(row.savedCost)}{" "}
            <span className="text-dim">
              ({pct(row.unoptimizedCost > 0 ? row.savedCost / row.unoptimizedCost : 0, 1)})
            </span>
          </span>
        ),
    },
    {
      key: "duration",
      header: "Duration",
      align: "right",
      sort: (row) => row.durationMs ?? -1,
      render: (row) => fmtMs(row.durationMs),
    },
    {
      key: "ttft",
      header: "TTFT",
      title: "Time to first token",
      align: "right",
      sort: (row) => row.ttftMs ?? -1,
      render: (row) => <span className="text-dim">{fmtMs(row.ttftMs)}</span>,
    },
    {
      key: "status",
      header: "Status",
      sort: (row) => rowStatus(row),
      render: (row) => {
        const status = rowStatus(row)
        // A failed or aborted row names its stop reason; any other reason is a normal end, so the cell keeps one line.
        const detail = status === "completed" ? "" : row.stopReason || ""
        return (
          <span className="flex min-w-0 items-center gap-2" title={row.errorMessage ?? undefined}>
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ background: STATUS_TONE[status] }}
            />
            <span className="min-w-0">
              <span className="block">{STATUS_LABEL[status]}</span>
              {/* `toolUse` is how a normal run stops, so it says nothing a second time. */}
              {detail && <span className="mono block truncate text-[11px] text-dim">{detail}</span>}
            </span>
          </span>
        )
      },
    },
  ]
}
