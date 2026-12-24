import { NextResponse, type NextRequest } from "next/server"
import { createHash, timingSafeEqual } from "node:crypto"

/** With SCHRODRIVE_API_KEY set, the browser asks for it (any user name, the key as password). */
export function proxy(req: NextRequest) {
  const key = process.env.SCHRODRIVE_API_KEY
  if (!key) return NextResponse.next()
  const [kind, value = ""] = (req.headers.get("authorization") ?? "").split(" ")
  if (kind.toLowerCase() === "basic") {
    const pair = Buffer.from(value, "base64").toString()
    const given = pair.includes(":") ? pair.slice(pair.indexOf(":") + 1) : ""
    const digest = (s: string) => createHash("sha256").update(s).digest()
    if (timingSafeEqual(digest(given), digest(key))) return NextResponse.next()
  }
  return new NextResponse("SchröDrive needs its API key as the password.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="SchroDrive", charset="UTF-8"' },
  })
}
