import {afterEach, expect, test, vi} from "vitest"
import {cleanup, renderHook, waitFor} from "@testing-library/react"
import {useFx, useSessionTrace} from "../src/lib/data"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

test("a browser with no saved currency opens in the server's default", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url === "/settings" ? { currency: "EUR" } : {}),
    })),
  )
  const { result } = renderHook(() => useFx())
  await waitFor(() => expect(result.current.fx.cur).toBe("EUR"))
  expect(result.current.money(1)).toBe("€0.92")
})

test("a refused session read leaves no trace, so the page shows its empty state", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: "Session file not found." }) })),
  )
  const { result } = renderHook(() => useSessionTrace("/gone/session.jsonl"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.trace).toBeNull()
})
