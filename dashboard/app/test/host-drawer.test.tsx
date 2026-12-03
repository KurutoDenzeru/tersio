import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { HeadroomDrawer, HostDrawer } from "../src/components/agents/how-to-node-ui"
import { ModeBanner, type ModeState } from "../src/components/agents/shell"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test("the OMP drawer shows the Headroom safety notice without a duplicate control", async () => {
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

  const title = await screen.findByText("Headroom is disabled for OMP")
  expect(title.closest('[role="alert"]')?.textContent).toContain("existing OMP proxy route remains configured")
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
  expect(banner.title).toContain("OMP Headroom session mode is disabled")
  expect(banner.title).toContain("existing OMP proxy routes may still send traffic")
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
  expect(screen.getByText(/This is a default, not the current session state/).textContent)
    .toContain("Existing OMP proxy routes may still send traffic")
  expect(await screen.findByText("No supported agent was detected on this machine.")).toBeTruthy()
})
