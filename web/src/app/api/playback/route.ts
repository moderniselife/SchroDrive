import { NextResponse } from "next/server"

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8978"

export const dynamic = "force-dynamic"

export async function GET() {
  try {
    const res = await fetch(`${BACKEND_URL}/api/playback`, { cache: "no-store" })
    return NextResponse.json(await res.json(), { status: res.status })
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 502 })
  }
}
