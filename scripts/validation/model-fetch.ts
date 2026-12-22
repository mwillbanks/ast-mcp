type FetchModel = (url: string | URL, init?: RequestInit) => Promise<Response>;

// The Hub throttles shared runners in five-minute windows. Keep qualification
// mandatory and return the final HTTP error to Transformers unchanged.
export function modelFetch(
  fetchFile: FetchModel,
  wait: (ms: number) => Promise<void>,
): FetchModel {
  return async (url, init) => {
    const response = await fetchFile(url, init);
    if (response.status !== 429) return response;
    const retryAfter = response.headers.get("retry-after");
    const reset = response.headers.get("ratelimit")?.match(/;\s*t=(\d+)/)?.[1];
    const seconds = Number(retryAfter ?? reset ?? 300);
    if (seconds > 300) return response;
    await response.body?.cancel();
    await wait(
      (Number.isFinite(seconds) && seconds >= 0 ? seconds + 1 : 301) * 1000,
    );
    return fetchFile(url, init);
  };
}
