import { NextRequest, NextResponse } from "next/server"

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8978"

/** Passes local torrent requests on to the backend. */
async function forward(request: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const path = ((await params).path ?? []).map((p) => `/${encodeURIComponent(p)}`).join("")
  const body = request.method === "GET" || request.method === "DELETE" ? undefined : await request.text()
  try {
    const response = await fetch(`${BACKEND_URL}/api/local-torrents${path}${request.nextUrl.search}`, {
      method: request.method,
      cache: "no-store",
      ...(body ? { body, headers: { "Content-Type": "application/json" } } : {}),
    })
    return NextResponse.json(await response.json(), { status: response.status })
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 })
  }
}

export { forward as GET, forward as POST, forward as PUT, forward as DELETE }
