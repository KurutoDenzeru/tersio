import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react"
import type {ComponentProps} from "react"
import {useState} from "react"
import {afterEach, expect, test, vi} from "vitest"
import {TokenfoldDrawer, HostDrawer} from "../src/components/agents/how-to-node-ui"
import {ModeBanner, type ModeState} from "../src/components/agents/shell"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const HOST_STATE = {
  installed: { omp: true },
  present: { omp: true },
  versions: {},
  modeVersions: {},
}

const BASE_MODES: ModeState = {
  comboDefault: "off",
  comboLevel: "off",
  cavemanDefault: "off",
  rtkDefault: false,
  ponytailDefault: "off",
  tokenfoldDefault: "off",
  codegraphDefault: "off",
  codegraphSync: "live",
}

function renderHostDrawer(overrides: Partial<ComponentProps<typeof HostDrawer>> = {}) {
  return render(
    <HostDrawer
      node="host-omp"
      open
      onOpenChange={() => {}}
      modes={null}
      hostState={HOST_STATE}
      loaded
      busy={null}
      onSet={() => {}}
      onHostAction={() => {}}
      onSaved={() => {}}
      {...overrides}
    />,
  )
}

function renderTokenfoldDrawer(overrides: Partial<ComponentProps<typeof TokenfoldDrawer>> = {}) {
  return render(
    <TokenfoldDrawer
      open
      onOpenChange={() => {}}
      modes={null}
      hostState={HOST_STATE}
      loaded
      busy={null}
      onSet={() => {}}
      onHostAction={() => {}}
      onSaved={() => {}}
      {...overrides}
    />,
  )
}

test("Trim-2 host switch is off by default, saves only its host, and shows real byte metrics", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return {
        ok: true,
        json: async () =>
          url === "/settings"
            ? { hosts: { omp: { trim2Default: false } } }
            : { hosts: { omp: { bytesSaved: 1234, calls: 2, retrievals: 1 } } },
      }
    }),
  )
  renderHostDrawer()

  const toggle = await screen.findByRole("switch", { name: "Trim-2 default for omp" })
  expect((toggle as HTMLButtonElement).getAttribute("aria-checked")).toBe("false")
  expect(
    await screen.findByText(/1,234 bytes saved · 2 results shrunk/),
  ).toBeTruthy()
  expect(screen.getByText(/Shrinks long tool results/)).toBeTruthy()
  expect(screen.getByText(/Takes effect on the next session/)).toBeTruthy()

  fireEvent.click(toggle)
  await waitFor(() =>
    expect(calls).toContainEqual({
      url: "/settings",
      init: expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ trim2Default: true, host: "omp" }),
      }),
    }),
  )
})

test("Trim-2 setting survives drawer close and reopen using the persisted host section", async () => {
  const saved = { trim2Default: false }
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/settings" && init?.method === "POST") {
      Object.assign(saved, JSON.parse(String(init.body)))
      return { ok: true, json: async () => ({ ok: true }) }
    }
    if (url === "/settings")
      return { ok: true, json: async () => ({ hosts: { omp: { ...saved } } }) }
    return {
      ok: true,
      json: async () => ({ hosts: { omp: { bytesSaved: 0, calls: 0, retrievals: 0 } } }),
    }
  })
  vi.stubGlobal("fetch", fetchMock)

  function Harness() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <button onClick={() => setOpen(!open)}>{open ? "Close OMP" : "Reopen OMP"}</button>
        {open ? (
          <HostDrawer
            node="host-omp"
            open
            onOpenChange={setOpen}
            modes={null}
            hostState={HOST_STATE}
            loaded
            busy={null}
            onSet={() => {}}
            onHostAction={() => {}}
            onSaved={() => {}}
          />
        ) : null}
      </>
    )
  }

  const view = render(<Harness />)
  const close = view.container.querySelector("button") as HTMLButtonElement
  const toggle = await screen.findByRole("switch", { name: "Trim-2 default for omp" })
  fireEvent.click(toggle)
  await waitFor(() => expect(saved.trim2Default).toBe(true))

  fireEvent.click(close)
  fireEvent.click(screen.getByRole("button", { name: "Reopen OMP" }))
  const reopened = await screen.findByRole("switch", { name: "Trim-2 default for omp" })
  await waitFor(() => expect(reopened.getAttribute("aria-checked")).toBe("true"))
  expect(fetchMock).toHaveBeenCalledWith("/settings")
})

test("Trim-2 controls and metrics stay absent for unsupported hosts", async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ hosts: {} }) }))
  vi.stubGlobal("fetch", fetchMock)
  renderHostDrawer({
    node: "host-codex",
    hostState: {
      ...HOST_STATE,
      installed: { ...HOST_STATE.installed, codex: true },
      present: { ...HOST_STATE.present, codex: true },
    },
  })

  const drawer = await screen.findByRole("dialog")
  expect(drawer.textContent).toContain("Codex")
  expect(screen.queryByRole("switch", { name: "Trim-2 default for codex" })).toBeNull()
  expect(fetchMock).not.toHaveBeenCalledWith("/api/trim2")
})

test("failed Trim-2 stats fetch shows unavailable, not zero", async () => {
  const trim2Fetch = Promise.withResolvers()
  const fetchMock = vi.fn((url: string) => {
    if (url === "/api/trim2") return trim2Fetch.promise
    return Promise.resolve({ ok: true, json: async () => ({ hosts: { omp: { trim2Default: false } } }) })
  })
  vi.stubGlobal("fetch", fetchMock)
  renderHostDrawer()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/trim2"))
  await act(async () => trim2Fetch.reject(new Error("offline")))
  expect(await screen.findByText(/Statistics unavailable/)).toBeTruthy()
})



test.each([false, true])(
  "an older rejected save cannot roll back a newer repeated value (saved: %s)",
  async (savedLast) => {
    const pending: Array<(value: { ok: boolean; error?: string }) => void> = []
    let saved = "off"
    const onSaved = vi.fn()
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const { promise, resolve } = Promise.withResolvers<{
            ok: boolean
            json: () => Promise<{ ok: boolean; error?: string }>
          }>()
          pending.push((value) => resolve({ ok: true, json: async () => value }))
          return promise
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ cavemanDefault: saved, hosts: {} }),
        })
      }),
    )
    renderHostDrawer({ onSaved })

    const select = await screen.findByRole("combobox", { name: "Caveman default for omp" })
    await waitFor(() => expect(select.hasAttribute("disabled")).toBe(false))
    const choose = async (label: string) => {
      fireEvent.click(select)
      const option = await screen.findByRole("option", { name: label })
      fireEvent.pointerDown(option, { pointerType: "mouse" })
      fireEvent.click(option)
    }
    await choose("Lite")
    await choose("Full")
    await choose("Lite")
    await waitFor(() => expect(pending).toHaveLength(1))
    await act(async () => pending[0]({ ok: false, error: "Rejected" }))
    expect(select.textContent).toContain("Lite")
    await waitFor(() => expect(pending).toHaveLength(2))
    saved = "full"
    await act(async () => pending[1]({ ok: true }))
    await waitFor(() => expect(pending).toHaveLength(3))
    if (savedLast) saved = "lite"
    await act(async () => pending[2](savedLast ? { ok: true } : { ok: false, error: "Rejected" }))
    await waitFor(() => expect(select.textContent).toContain(savedLast ? "Lite" : "Full"))
    expect(onSaved).toHaveBeenCalledTimes(savedLast ? 2 : 1)
  },
)

test.each([false, true])(
  "OMP route switch permits only restoration (routed: %s)",
  async (routed) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return { ok: true, json: async () => ({ ok: true }) }
      }
      return {
        ok: true,
        json: async () =>
          url.includes("health")
            ? { tokenfold: { present: !routed } }
            : // OMP is installed either way: the missing switch must come from the no-durable-route rule,
              // not from the agent being absent.
              {
                targets: [
                  {
                    name: "omp",
                    label: "OMP",
                    routed,
                    durable: false,
                    agentPresent: true,
                    agentInstalled: true,
                  },
                ],
              },
      }
    })
    vi.stubGlobal("fetch", fetchMock)
    renderTokenfoldDrawer()

    await screen.findByText("OMP")
    const route = screen.queryByRole("switch", { name: "Route OMP through tokenfold" })
    if (!routed) {
      // Nothing to switch: a dead control is gone rather than shown disabled.
      expect(route).toBeNull()
      return
    }
    // A routed install keeps the switch, because that is the only way back to the old endpoint.
    expect(route).not.toBeNull()
    fireEvent.click(route as HTMLElement)
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/tokenfold/route"),
        expect.objectContaining({ body: JSON.stringify({ name: "omp", on: false }) }),
      ),
    )
  },
)


function renderOmpRow(modes: ModeState, detail: string) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/api/tokenfold/route")
          ? {
              endpoint: "http://127.0.0.1:8787/",
              port: 8787,
              targets: [
                {
                  name: "omp",
                  label: "Oh My Pi",
                  routed: false,
                  durable: true,
                  agentInstalled: true,
                  agentPresent: true,
                  detail,
                },
              ],
            }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer({ modes })
}



test("a missing Tokenfold binary is not reported as session-only compression", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/api/tokenfold/route")
          ? {
              endpoint: "http://127.0.0.1:8787/",
              port: 8787,
              targets: [
                {
                  name: "omp",
                  label: "Oh My Pi",
                  routed: false,
                  durable: true,
                  agentInstalled: true,
                  agentPresent: true,
                  detail: "not routed",
                },
              ],
            }
          : { tokenfold: { present: false }, targets: [] },
    })),
  )
  renderTokenfoldDrawer({ modes: { ...BASE_MODES, tokenfoldDefault: "on" } })
  // The default is on, but without the binary nothing compresses: the badge must not claim it does.
  expect(await screen.findByText("off")).toBeTruthy()
  expect(screen.queryByText("session only")).toBeNull()
})




test("a running gateway under the local policy is reported as two owners, not one", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/api/tokenfold/route")
          ? {
              endpoint: "http://127.0.0.1:8787/",
              port: 8787,
              litellm: { policy: "local", enabled: true, gatewayUp: true, compressorUp: true },
              targets: [],
            }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer()
  // `enable` refuses under local, so this state means both compress the same models.
  expect(await screen.findByText(/again by the running guardrail/)).toBeTruthy()
})
