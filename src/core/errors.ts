/**
 * SchroDrive — Custom Errors
 */

/**
 * Thrown when a torrent is permanently unplayable (e.g. RAR archive,
 * or files inside cannot be mapped to streamable debrid download links).
 */
export class UnplayableTorrentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnplayableTorrentError";
    // Set the prototype explicitly.
    Object.setPrototypeOf(this, UnplayableTorrentError.prototype);
  }
}

/**
 * A download link could not be fetched for a reason that says nothing about the
 * torrent itself (rate limit, provider outage, network, bad token). These must
 * never count towards flagging a torrent as dead.
 */
export class TransientResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientResolutionError";
  }
}

export function isTransientResolutionFailure(err: any): boolean {
  const status = err?.response?.status ?? err?.status;
  if (typeof status === "number") {
    return [401, 403, 408, 423, 429].includes(status) || status >= 500;
  }
  // No HTTP response at all: timeout, DNS, connection reset
  return !!(err?.isAxiosError || err?.code) || /rate limit|too many requests|timeout/i.test(String(err?.message));
}
