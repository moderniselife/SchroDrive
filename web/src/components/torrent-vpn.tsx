"use client"

import { useRef, useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

interface Vpn {
  state: "off" | "connecting" | "connected" | "failing"
  from: "saved" | "environment" | null
  kind: string | null
  server: string | null
  dns: string[]
  error: string | null
}
interface Reply { ok: boolean; error?: string; vpn?: Vpn; hidden?: boolean; inside?: { address: string; dns_seen_as: string[] }; outside?: { address: string | null } }

const KINDS: Record<string, string> = { wireguard: "WireGuard", openvpn: "OpenVPN", proxy: "SOCKS5 proxy" }
const STATES = { off: "Off", connecting: "Connecting", connected: "Connected", failing: "Not working, torrents are stopped" }
const API = "/api/local-torrents/vpn"
const ask = (method: string, path = "", body?: object): Promise<Reply> =>
  fetch(`${API}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }).then((r) => r.json()).catch(() => ({ ok: false, error: "SchroDrive didn't answer" }))

/** The VPN or proxy every torrent goes through. */
export function TorrentVpn() {
  const { data, mutate } = useSWR<Reply>(API, () => ask("GET"), { refreshInterval: 10_000 })
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const v = data?.vpn
  if (!v) return null

  async function run(work: () => Promise<Reply>, done: (r: Reply) => void) {
    setBusy(true)
    const r = await work()
    setBusy(false)
    if (r.ok) done(r)
    else toast.error(r.error || "That didn't work", { duration: 12_000 })
    void mutate()
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>VPN or proxy</CardTitle>
          <Badge variant={v.state === "connected" ? "default" : v.state === "failing" ? "destructive" : "secondary"}>{STATES[v.state]}</Badge>
        </div>
        <CardDescription>
          {v.error ?? (v.state === "off"
            ? "Torrents use your normal connection."
            : `${KINDS[v.kind ?? ""] ?? "VPN"}${v.server ? ` through ${v.server}` : ""}.${v.dns.length ? ` Names are looked up by ${v.dns.join(", ")} only.` : ""} If it drops, torrents stop.`)}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => setEditing(true)}>{v.state === "off" ? "Set up" : "Change"}</Button>
        {v.state === "connected" && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => ask("POST", "/check"), (r) => {
            const seen = r.inside?.dns_seen_as.length ? ` DNS: ${r.inside.dns_seen_as.join(", ")}.` : ""
            if (r.hidden) toast.success(`Hidden. Torrents appear as ${r.inside?.address}, you as ${r.outside?.address ?? "unknown"}.${seen}`, { duration: 15_000 })
            else toast.error(`Torrents appear as your own address, ${r.inside?.address}.${seen}`, { duration: 30_000 })
          })}>{busy ? "Checking…" : "Check for leaks"}</Button>
        )}
        {v.from === "saved" && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => {
            if (window.confirm("Stop using it? Torrents will use your normal connection, where others can see your address.")) void run(() => ask("DELETE"), () => toast.success("Torrents use your normal connection"))
          }}>Stop using it</Button>
        )}
      </CardContent>
      {editing && <SetUp onClose={() => { setEditing(false); void mutate() }} />}
    </Card>
  )
}

function SetUp({ onClose }: { onClose: () => void }) {
  const [f, setF] = useState({ config: "", username: "", password: "", proxy: "" })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const openvpn = f.config.trim() !== "" && !/^\s*\[interface\]/im.test(f.config)

  async function save() {
    setBusy(true)
    setError(null)
    const r = await ask("PUT", "", f)
    setBusy(false)
    if (!r.ok) setError(r.error ?? "That didn't work")
    else if (r.vpn?.state === "failing") setError(`Saved, but it doesn't connect: ${r.vpn.error}. Torrents wait until it does.`)
    else { toast.success("Connected"); onClose() }
  }
  const field = (key: "username" | "password" | "proxy", label: string, placeholder = "") => (
    <div className="space-y-1">
      <Label htmlFor={`vpn-${key}`}>{label}</Label>
      <Input id={`vpn-${key}`} type={key === "password" ? "password" : "text"} autoComplete="off" placeholder={placeholder} value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </div>
  )

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>VPN or proxy for torrents</DialogTitle>
          <DialogDescription>From your provider&apos;s site, get a WireGuard (.conf) or OpenVPN (.ovpn) file. Only torrents go through it.</DialogDescription>
        </DialogHeader>
        <form id="vpn" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <div className="space-y-1">
            <Label htmlFor="vpn-config">VPN file</Label>
            <textarea id="vpn-config" rows={7} spellCheck={false} className="w-full rounded-md border bg-transparent p-2 font-mono text-xs" placeholder="[Interface]…" value={f.config} onChange={(e) => setF({ ...f, config: e.target.value })} />
            <Button type="button" variant="outline" size="sm" onClick={() => file.current?.click()}>Choose a file</Button>
            <input ref={file} type="file" accept=".conf,.ovpn" hidden onChange={(e) => { const x = e.target.files?.[0]; e.target.value = ""; if (x) void x.text().then((config) => setF((o) => ({ ...o, config }))) }} />
          </div>
          {openvpn && <div className="grid grid-cols-2 gap-3">{field("username", "OpenVPN username")}{field("password", "OpenVPN password")}</div>}
          {!f.config.trim() && field("proxy", "Or a SOCKS5 proxy", "socks5://user:password@host:1080")}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button type="submit" form="vpn" disabled={busy || (!f.config.trim() && !f.proxy.trim())}>{busy ? "Connecting…" : "Save and connect"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
