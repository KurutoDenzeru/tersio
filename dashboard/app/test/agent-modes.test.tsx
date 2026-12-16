import {afterEach, expect, test, vi} from "vitest"
import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react"
import {AgentModes} from "../src/components/agents/how-to-node-ui"

vi.mock("../src/components/toaster", () => ({ useToast: () => () => {} }))
vi.mock("../src/components/ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked: boolean
    onCheckedChange: (value: boolean) => void
    "aria-label": string
  }) => (
    <button
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      {...props}
    />
  ),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test("concurrent failed changes roll back to the last confirmed value", async () => {
  const replies: Array<(response: Response) => void> = []
  const fetchMock = vi.fn((_url: string, options?: RequestInit) =>
    options?.method === "POST"
      ? new Promise<Response>((resolve) => replies.push(resolve))
      : Promise.resolve({ ok: true, json: async () => ({ rtkDefault: false }) } as Response),
  )
  vi.stubGlobal("fetch", fetchMock)
  render(<AgentModes host="omp" onSaved={() => {}} />)
  const toggle = await screen.findByRole("switch", { name: "RTK default for omp" })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
  await waitFor(() => expect(replies).toHaveLength(1))
  await act(async () => {
    replies[0]({ json: async () => ({ ok: false }) } as Response)
  })
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"))
})

test("a later failure restores an earlier successful save", async () => {
  const replies: Array<(response: Response) => void> = []
  let saved = false
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, options?: RequestInit) =>
      options?.method === "POST"
        ? new Promise<Response>((resolve) => replies.push(resolve))
        : Promise.resolve({ ok: true, json: async () => ({ rtkDefault: saved }) } as Response),
    ),
  )
  render(<AgentModes host="omp" onSaved={() => {}} />)
  const toggle = await screen.findByRole("switch", { name: "RTK default for omp" })
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
  await waitFor(() => expect(replies).toHaveLength(1))
  saved = true
  await act(async () => {
    replies[0]({ json: async () => ({ ok: true }) } as Response)
  })
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"))
  await waitFor(() => expect(replies).toHaveLength(2))
  await act(async () => {
    replies[1]({ json: async () => ({ ok: false }) } as Response)
  })
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
})
