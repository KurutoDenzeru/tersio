import {describe, expect, test} from "vitest"
import {
    agentModeRows,
    defaultPositions,
    edgeLit,
    pipelineGraph,
    storedPositionsVersion,
} from "../src/components/agents/pipeline-model"
import type {ModeState} from "../src/components/agents/shell"

const modes: ModeState = {
  comboDefault: "off",
  comboLevel: "off",
  cavemanDefault: "off",
  rtkDefault: false,
  ponytailDefault: "off",
  pstackDefault: "off",
  tokenfoldDefault: "off",
  codegraphDefault: "on",
  codegraphSync: "live",
}

describe("Quick start graph", () => {
  test("chains the prompt modes, and each band hands its work to the output with one line", () => {
    const graph = pipelineGraph(["omp", "pi", "opencode"])
    const positions = defaultPositions(["omp", "pi", "opencode"])

    expect(graph.edges).toContainEqual({ from: "prompt", to: "group-modes" })
    // pstack is opt-in now, so it leaves the prompt chain and hands its work to the output with the extras.
    expect(graph.edges).toContainEqual({ from: "caveman", to: "rtk" })
    expect(graph.edges).not.toContainEqual({ from: "caveman", to: "pstack" })
    expect(graph.edges).toContainEqual({ from: "rtk", to: "ponytail" })
    expect(graph.edges).toContainEqual({ from: "group-modes", to: "output" })
    expect(graph.edges).toContainEqual({ from: "group-optional", to: "output" })
    // One connector per band: three hosts must not draw three lines.
    expect(graph.edges.filter((edge) => edge.from === "group-hosts")).toHaveLength(1)
    expect(graph.edges.filter((edge) => edge.from === "group-optional")).toHaveLength(1)

    const entries = Object.entries(positions)
    for (let i = 0; i < entries.length; i += 1) {
      const [id, a] = entries[i]!
      for (const [otherId, b] of entries.slice(i + 1)) {
        const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
        expect(overlap, `${id} overlaps ${otherId}`).toBe(false)
      }
    }
  })

  test("a band is lit when any member is, and dark when every member is off", () => {
    const hosts = { installed: { omp: true }, present: {}, versions: {}, modeVersions: {} }
    expect(edgeLit("group-hosts", modes, hosts as never)).toBe(true)
    // CodeGraph is outside the prompt chain, so it cannot light the feedback band's own connector.
    expect(edgeLit("group-modes", modes, hosts as never)).toBe(false)
    const lit = { ...modes, rtkDefault: true }
    expect(edgeLit("group-modes", lit, hosts as never)).toBe(true)
    // The optional band ships on: CodeGraph defaults to on, tokenfold to off.
    expect(edgeLit("group-optional", modes, hosts as never)).toBe(true)
  })

  test("stored layouts older than the bands fall back to the default", () => {
    expect(
      storedPositionsVersion({ layout: 1, boxes: { prompt: { x: 8, y: 8, w: 224, h: 72 } } }),
    ).toEqual({})
    expect(
      storedPositionsVersion({
        layout: 3,
        boxes: { prompt: { x: 8, y: 8, w: 224, h: 72 }, bad: "x" },
      }),
    ).toEqual({ prompt: { x: 8, y: 8, w: 224, h: 72 } })
  })
})
test("shows the saved OMP Tokenfold default as a session-only gateway", () => {
  const configured: ModeState = { ...modes, tokenfoldDefault: "on" }
  for (const route of [true, false, undefined]) {
    const omp = agentModeRows("omp", configured, route).find((row) => row.key === "tokenfold")
    expect(omp).toMatchObject({
      label: "on; session only",
      on: true,
      title: expect.stringContaining(
        "Saved default: on. When enabled, a new OMP session uses a session-only transport",
      ),
    })
    expect(omp?.title).toContain("existing OMP proxy routes may still send traffic")
    expect(omp?.title).toContain(
      "Vertex, unsupported APIs, judgment and discovery or prewarm requests may bypass it",
    )
  }
  expect(agentModeRows("pi", configured, true).find((row) => row.key === "tokenfold")).toMatchObject(
    {
      label: "on",
      on: true,
    },
  )
  expect(
    agentModeRows("omp", { ...configured, hosts: { omp: { tokenfoldDefault: "off" } } }).find(
      (row) => row.key === "tokenfold",
    ),
  ).toMatchObject({ label: "off", on: false, title: expect.stringContaining("Saved default: off") })
  expect(
    agentModeRows("omp", { ...modes, hosts: { omp: { tokenfoldDefault: "on" } } }).find(
      (row) => row.key === "tokenfold",
    ),
  ).toMatchObject({ label: "on; session only", on: true })
})

test("shows CodeGraph as unavailable only for hosts without its extension", () => {
  const modes: ModeState = {
    comboDefault: "off",
    comboLevel: "off",
    cavemanDefault: "off",
    rtkDefault: false,
    ponytailDefault: "off",
    pstackDefault: "off",
    tokenfoldDefault: "off",
    codegraphDefault: "on",
    codegraphSync: "live",
  }

  // Codex reads the flag through its edit hook and DeepSeek Harness through the mounted MCP tool,
  // so only Claude Code still has no surface at all to name.
  for (const host of ["claude"]) {
    expect(agentModeRows(host, modes).find((row) => row.key === "codegraph")).toMatchObject({
      label: "n/a",
      on: false,
    })
  }
  for (const host of ["omp", "pi", "pig", "opencode", "codex", "dsh"]) {
    expect(agentModeRows(host, modes).find((row) => row.key === "codegraph")).toMatchObject({
      label: "on",
      on: true,
    })
  }
})
