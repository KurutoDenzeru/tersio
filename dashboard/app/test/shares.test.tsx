import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { BarList } from "../src/components/charts"
import { CostsPage } from "../src/components/agents/costs"
import { ProvidersPage } from "../src/components/agents/providers"
import type { AgentStats } from "../src/lib/data"

// Recharts draws nothing these tests read.
vi.mock("../src/components/ui/chart", () => ({
  ChartContainer: () => null,
  ChartTooltip: () => null,
  ChartTooltipContent: () => null,
}))
afterEach(cleanup)

const usd = (v: number): string => `$${v}`
const widths = (values: number[]): string[] => {
  const { container, unmount } = render(
    <BarList rows={values.map((value, i) => ({ key: `r${i}`, label: `r${i}`, value }))} money={usd} />,
  )
  const found = [...container.querySelectorAll<HTMLElement>("li [style]")].map((el) => el.style.width)
  unmount()
  return found
}

test("shares and bars of a total under one dollar use the real total", () => {
  const row = (key: string, costUsd: number) => ({
    key, provider: "openrouter", requests: 1, unpricedRequests: 0, costUsd, total: 10, cacheRate: 0,
  })
  const agent = {
    range: "1h", bucketMs: 300_000, series: [], modelSeries: [],
    byModel: [row("gpt-5", 0.3), row("claude-haiku-4", 0.1)],
    overall: {
      requests: 2, unpricedRequests: 0, costUsd: 0.4,
      costMix: { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0.4 },
    },
  } as unknown as AgentStats
  render(<CostsPage agent={agent} money={usd} />)
  expect(screen.getByText("75.0%")).toBeTruthy()
  expect(screen.getByText("25.0%")).toBeTruthy()

  expect(widths([0.5, 0.25])).toEqual(["100%", "50%"])
  expect(widths([4, 2])).toEqual(["100%", "50%"])
  expect(widths([0, 0])).toEqual(["0%", "0%"])
  expect(widths([])).toEqual([])
})

test("the provider burn card names five-minute buckets when cost has unpriced requests", () => {
  const agent = {
    range: "1h", bucketMs: 300_000, cutoff: 0, series: [], seriesByProvider: [], byProvider: [],
    providerHourly: [], windowInsights: [], usageSeries: [],
    overall: { requests: 2, failed: 0, errorRate: 0, total: 0, costUsd: 0, unpricedRequests: 1 },
  } as unknown as AgentStats
  render(<ProvidersPage agent={agent} money={usd} />)
  fireEvent.click(screen.getByRole("tab", { name: "Cost" }))
  expect(
    screen.getByText("API-equivalent estimate per 5 minutes; excludes unpriced subscription requests"),
  ).toBeTruthy()
})
