import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { HeadroomDrawer, HostDrawer } from "../src/components/agents/how-to-node-ui"
import { ModeBanner, type ModeState } from "../src/components/agents/shell"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test("the OMP drawer explains the session-only gateway without a duplicate control", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ headroomDefault: "on", hosts: {} }),
  })))
  render(
    <HostDrawer
      node="host-omp"
      open
      onOpenChange={() => { }}
      modes={null}
      hostState={{ installed: { omp: true }, present: { omp: true }, versions: {}, modeVersions: {} }}
      loaded
      busy={null}
      onSet={() => { }}
      onHostAction={() => { }}
      onSaved={() => { }}
    />,
  )

  const title = await screen.findByText("Headroom for OMP is session-only")
  const alert = title.closest('[role="alert"]')?.textContent
  expect(alert).toContain("existing OMP proxy route remains configured")
  expect(alert).toContain("Permanent OMP routes stay disabled")
  expect(alert).toContain("Custom providers without payload events, Vertex, unsupported APIs")
  expect(alert).toContain("streaming features are limited")
  expect(screen.queryByRole("combobox", { name: "Headroom default for omp" })).toBeNull()
})

test("shared Headroom default does not promise that OMP sessions or proxy routes are off", async () => {
  const modes: ModeState = {
    comboDefault: "off",
    comboLevel: "off",
    cavemanDefault: "off",
    rtkDefault: false,
    ponytailDefault: "off",
    pstackDefault: "off",
    headroomDefault: "on",
    codegraphDefault: "on",
    codegraphSync: "live",
  }
  vi.stubGlobal("ResizeObserver", class {
    observe() { }
    disconnect() { }
  })
  render(<ModeBanner modes={modes} onOpen={() => { }} />)
  const banner = screen.getByRole("button")
  expect(banner.textContent).toContain("DEFAULTS")
  expect(banner.textContent).toContain("headroom:ON")
  expect(banner.title).toContain("OMP Headroom. When enabled, a new OMP session uses a session-only transport")
  expect(banner.title).toContain("Vertex, unsupported APIs, judgment and discovery or prewarm requests may bypass it")
  cleanup()

  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ headroom: { present: true }, targets: [] }),
  })))
  render(
    <HeadroomDrawer
      open
      onOpenChange={() => { }}
      modes={modes}
      hostState={{ installed: { omp: true }, present: { omp: true }, versions: {}, modeVersions: {} }}
      loaded
      busy={null}
      onSet={() => { }}
      onHostAction={() => { }}
      onSaved={() => { }}
    />,
  )
  expect(screen.getByText("Shared session default")).toBeTruthy()
  const note = screen.getByText(/This is a default, not the current session state/).textContent
  expect(note).toContain("session-only transport")
  expect(note).toContain("Permanent OMP routes stay disabled")
  expect(note).toContain("Vertex, unsupported APIs, judgment and discovery or prewarm requests may bypass it")
  expect(await screen.findByText("No supported agent was detected on this machine.")).toBeTruthy()
})

test.each([false, true])("an older rejected save cannot roll back a newer repeated value (saved: %s)", async (savedLast) => {
  const pending: Array<(value: { ok: boolean; error?: string }) => void> = []
  let saved = "off"
  const onSaved = vi.fn()
  vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean; json: () => Promise<{ ok: boolean; error?: string }> }>()
      pending.push((value) => resolve({ ok: true, json: async () => value }))
      return promise
    }
    return Promise.resolve({ ok: true, json: async () => ({ cavemanDefault: saved, hosts: {} }) })
  }))
  render(
    <HostDrawer
      node="host-omp"
      open
      onOpenChange={() => { }}
      modes={null}
      hostState={{ installed: { omp: true }, present: { omp: true }, versions: {}, modeVersions: {} }}
      loaded
      busy={null}
      onSet={() => { }}
      onHostAction={() => { }}
      onSaved={onSaved}
    />,
  )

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
})

test.each([false, true])("OMP route switch permits only restoration (routed: %s)", async (routed) => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      return { ok: true, json: async () => ({ ok: true }) }
    }
    return {
      ok: true,
      json: async () => url.includes("health")
        ? { headroom: { present: !routed } }
        : { targets: [{ name: "omp", label: "OMP", routed, durable: false, agentPresent: !routed, agentInstalled: !routed }] },
    }
  })
  vi.stubGlobal("fetch", fetchMock)
  render(
    <HeadroomDrawer
      open
      onOpenChange={() => { }}
      modes={null}
      hostState={{ installed: { omp: true }, present: { omp: true }, versions: {}, modeVersions: {} }}
      loaded
      busy={null}
      onSet={() => { }}
      onHostAction={() => { }}
      onSaved={() => { }}
    />,
  )

  const route = await screen.findByRole("switch", { name: "Route OMP through headroom" })
  await waitFor(() => expect(route.getAttribute("aria-disabled") === "true").toBe(!routed))
  if (routed) {
    fireEvent.click(route)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/headroom/route"),
      expect.objectContaining({ body: JSON.stringify({ name: "omp", on: false }) }),
    ))
  }
})
