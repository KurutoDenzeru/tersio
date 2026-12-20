import {afterEach, expect, test, vi} from "vitest"
import {act, cleanup, renderHook, waitFor} from "@testing-library/react"
import {useFx, useSessionTrace} from "../src/lib/data"

/** A promise settled from outside; Promise.withResolvers needs Node 22 and the package supports 20.12. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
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

test("a currency picked while storage is blocked is not overwritten by the server's default", async () => {
  const settings = deferred<{ ok: boolean; json: () => Promise<unknown> }>()
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      url === "/settings" ? settings.promise : Promise.resolve({ ok: true, json: async () => ({}) }),
    ),
  )
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked")
  })
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked")
  })
  const { result } = renderHook(() => useFx())
  act(() => result.current.applyCurrency("JPY"))
  settings.resolve({ ok: true, json: async () => ({ currency: "EUR" }) })
  await settings.promise
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(result.current.fx.cur).toBe("JPY")
})

test("a refused session read leaves no trace, so the page shows its empty state", async () => {
  const answer = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>()
  const fetchMock = vi.fn(() => answer.promise)
  vi.stubGlobal("fetch", fetchMock)
  const { result } = renderHook(() => useSessionTrace("/gone/session.jsonl"))
  // The request is in flight: the read has started, and nothing has been decided yet.
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("api/agent/session?file=%2Fgone%2Fsession.jsonl"))
  expect(result.current.loading).toBe(true)
  answer.resolve({ ok: false, status: 404, json: async () => ({ ok: false, error: "Session file not found." }) })
  await waitFor(() => expect(result.current.loading).toBe(false))
  // The refusal's body is not a trace: before the status check it was stored as one.
  expect(result.current.trace).toBeNull()
})
