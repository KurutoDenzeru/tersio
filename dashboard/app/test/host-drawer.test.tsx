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
  pstackDefault: "off",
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
    await screen.findByText(/1,234 bytes saved · 2 compressed results · 1 successful retrievals/),
  ).toBeTruthy()
  expect(screen.getByText(/TERSIO_TRIM2=1 forces it on/)).toBeTruthy()
  expect(screen.getByText(/Restart the host to apply/)).toBeTruthy()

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

test("the OMP drawer explains the session-only gateway and owns its Tokenfold switch", async () => {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: true,
    json: async () =>
      init?.method === "POST" ? { ok: true } : { tokenfoldDefault: "on", hosts: {} },
  }))
  vi.stubGlobal("fetch", fetchMock)
  renderHostDrawer()

  const title = await screen.findByText("Tokenfold for OMP is session-only")
  const alert = title.closest('[role="alert"]')?.textContent
  expect(alert).toContain("existing OMP proxy route remains configured")
  expect(alert).toContain("Permanent OMP routes stay disabled")
  expect(alert).toContain("Custom providers without payload events, Vertex, unsupported APIs")
  expect(alert).toContain("streaming features are limited")
  // The per-agent default is a switch: turning it off writes OMP's own section only.
  const tokenfold = await screen.findByRole("switch", { name: "Tokenfold default for omp" })
  expect(screen.queryByRole("combobox", { name: "Tokenfold default for omp" })).toBeNull()
  fireEvent.click(tokenfold)
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      "/settings",
      expect.objectContaining({ body: JSON.stringify({ tokenfoldDefault: "off", host: "omp" }) }),
    ),
  )
})

test("shared Tokenfold default does not promise that OMP sessions or proxy routes are off", async () => {
  const modes: ModeState = { ...BASE_MODES, tokenfoldDefault: "on", codegraphDefault: "on" }
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  render(<ModeBanner modes={modes} onOpen={() => {}} />)
  const banner = screen.getByRole("button")
  expect(banner.textContent).toContain("DEFAULTS")
  expect(banner.textContent).toContain("tokenfold:ON")
  expect(banner.title).toContain(
    "OMP Tokenfold. When enabled, a new OMP session uses a session-only transport",
  )
  expect(banner.title).toContain(
    "Vertex, unsupported APIs, judgment and discovery or prewarm requests may bypass it",
  )
  cleanup()

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ tokenfold: { present: true }, targets: [] }),
    })),
  )
  renderTokenfoldDrawer({ modes })
  expect(screen.getByText("Shared session default")).toBeTruthy()
  const note = screen.getByText(/This is a default, not the current session state/).textContent
  expect(note).toContain("session-only transport")
  expect(note).toContain("Permanent OMP routes stay disabled")
  expect(note).toContain(
    "Vertex, unsupported APIs, judgment and discovery or prewarm requests may bypass it",
  )
  expect(await screen.findByText("No supported agent was detected on this machine.")).toBeTruthy()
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

test("with the shared default off, the OMP row explains it instead of leaking the route error", async () => {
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
                  detail: "route unknown: ENOENT: no such file or directory, open 'models.yml'",
                },
              ],
            }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer({ modes: BASE_MODES })
  const badge = await screen.findByText("off")
  expect(badge.title).toContain("shared session default is off")
  expect(badge.title).not.toContain("ENOENT")
})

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

test("an OMP-only override names itself in both directions", async () => {
  // OMP's own section says on while the shared default says off: the badge is on, and the
  // tooltip credits the override instead of the switch that would change nothing.
  renderOmpRow({ ...BASE_MODES, hosts: { omp: { tokenfoldDefault: "on" } } }, "not routed")
  const onBadge = await screen.findByText("session only")
  expect(onBadge.title).toContain("OMP's own default compresses")
  expect(onBadge.title).not.toContain("The shared session default")
  cleanup()
})

test("an OMP-only override that is off does not point at the shared switch", async () => {
  renderOmpRow(
    { ...BASE_MODES, tokenfoldDefault: "on", hosts: { omp: { tokenfoldDefault: "off" } } },
    "not routed",
  )
  const offBadge = await screen.findByText("off")
  expect(offBadge.title).toContain("OMP's own default is off")
  expect(offBadge.title).toContain("tersio modes tokenfold on --host omp")
  // The fix must name a control that exists: the per-agent Tokenfold row, not a missing heading.
  expect(offBadge.title).not.toContain("Default for new sessions below")
  expect(offBadge.title).toContain("Tokenfold row in Oh My Pi's own drawer")
  cleanup()
})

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

test("the drawer never invents a proxy port the server did not report", async () => {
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
          ? { endpoint: "http://127.0.0.1:8787/", targets: [] }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer()
  // The endpoint still shows, but no port is printed: a fallback would be a number nobody measured.
  expect(await screen.findByText("http://127.0.0.1:8787/v1")).toBeTruthy()
  expect(screen.queryByText("8787")).toBeNull()
  expect(screen.queryByText(/Proxy port/)).toBeNull()
})

test("the OMP row says session only, and the drawer states both proxy ports", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  const modes: ModeState = { ...BASE_MODES, tokenfoldDefault: "on", codegraphDefault: "on" }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/api/tokenfold/route")
          ? {
              endpoint: "http://127.0.0.1:8788/",
              port: 8788,
              sessionBridgePort: 8790,
              litellm: { policy: "gateway", enabled: true, gatewayUp: true, compressorUp: true },
              targets: [
                {
                  name: "omp",
                  label: "Oh My Pi",
                  routed: false,
                  durable: true,
                  agentInstalled: true,
                  agentPresent: true,
                  detail: "not routed: gpt-6.2-sol",
                },
              ],
            }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer({ modes })
  // A durable route is disabled for OMP by design; the row must not read as "compression off".
  const badge = await screen.findByText("session only")
  // The paragraph must not describe a switch OMP does not have.
  expect(screen.getByText(/OMP has no route switch/)).toBeTruthy()
  expect(badge.title).toContain("never takes a durable route")
  expect(badge.title).not.toContain("not routed")
  expect(badge.title).not.toContain("ENOENT")
  expect(badge.textContent).toBe("session only")
  // 8788 differs from the 8787 fallback, so this proves the API value is what renders.
  expect(screen.getByText("8788")).toBeTruthy()
  expect(screen.getByText("8790")).toBeTruthy()
  expect(screen.getByText("http://127.0.0.1:8788/v1")).toBeTruthy()
  // LiteLLM ownership sits next to the route, naming only the models it governs.
  expect(screen.getByText(/compressed by the gateway guardrail/)).toBeTruthy()
  expect(screen.getByText(/gateway up, compressor up/)).toBeTruthy()
})

test("a gateway policy with the stack down reads fail closed, not compressed", async () => {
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
              litellm: { policy: "gateway", enabled: true, gatewayUp: true, compressorUp: false },
              targets: [],
            }
          : { tokenfold: { present: true }, targets: [] },
    })),
  )
  renderTokenfoldDrawer()
  // The policy alone is not the owner: with the compressor down, the guardrail fails closed.
  expect(
    await screen.findByText(/fail closed: the policy is gateway but the stack is not answering/),
  ).toBeTruthy()
  // The health suffix still names which half is down, and the claim it replaces is gone.
  expect(screen.getByText(/gateway up, compressor down/)).toBeTruthy()
  expect(screen.queryByText(/compressed by the gateway guardrail/)).toBeNull()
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
