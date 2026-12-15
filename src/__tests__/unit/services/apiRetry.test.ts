import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_LIMITS } from '@/constants'
import { fetchWithRetry, setRetryBaseDelay } from '@/services/apiRetry'

describe('fetchWithRetry', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    setRetryBaseDelay(0)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    setRetryBaseDelay(API_LIMITS.RETRY_DELAY)
  })

  it('retries a 429 response for POST and returns the successful response', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))

    const response = await fetchWithRetry('https://example.test/resource', { method: 'POST' })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(response.status).toBe(200)
  })

  it('retries a 503 response for GET', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))

    const response = await fetchWithRetry('https://example.test/resource', { method: 'GET' })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(response.status).toBe(200)
  })

  it('does not retry a 503 response for POST', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))

    const response = await fetchWithRetry('https://example.test/resource', { method: 'POST' })

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(response.status).toBe(503)
  })

  it('returns the final retryable response after MAX_RETRIES attempts', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 429 }))

    const response = await fetchWithRetry('https://example.test/resource', { method: 'POST' })

    expect(fetchMock).toHaveBeenCalledTimes(API_LIMITS.MAX_RETRIES)
    expect(response.status).toBe(429)
  })
})
