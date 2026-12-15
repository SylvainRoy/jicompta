import { API_LIMITS } from '@/constants';

let retryBaseDelay: number = API_LIMITS.RETRY_DELAY;

export function setRetryBaseDelay(ms: number): void {
  retryBaseDelay = ms;
}

export async function fetchWithRetry(url: string, options: RequestInit): Promise<Response> {
  const method = (options.method ?? 'GET').toUpperCase();
  let failures = 0;

  while (true) {
    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      const canRetry = method === 'GET' && failures < API_LIMITS.MAX_RETRIES - 1;
      if (!canRetry) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryBaseDelay * 2 ** failures));
      failures++;
      continue;
    }

    const canRetry =
      response.status === 429 ||
      (method === 'GET' && response.status >= 500);
    if (!canRetry || failures >= API_LIMITS.MAX_RETRIES - 1) return response;

    await new Promise((resolve) => setTimeout(resolve, retryBaseDelay * 2 ** failures));
    failures++;
  }
}
