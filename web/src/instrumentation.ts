/** Every call this server makes to SchröDrive's API carries its key, when one is set. */
export function register() {
  const key = process.env.SCHRODRIVE_API_KEY
  if (!key || process.env.NEXT_RUNTIME !== "nodejs") return
  const backend = new URL(process.env.BACKEND_URL || "http://localhost:8978").origin
  const plain = globalThis.fetch
  globalThis.fetch = Object.assign(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!URL.canParse(url) || new URL(url).origin !== backend) return plain(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set("X-Api-Key", key)
    return plain(input, { ...init, headers })
  }) as typeof fetch, plain)
}
