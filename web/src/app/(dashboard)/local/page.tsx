"use client"

import { useRef, useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { FileUp, Lock, Pause, Play, Plus, Trash2 } from "lucide-react"
import { DelugeImport } from "@/components/deluge-import"
import { TorrentVpn } from "@/components/torrent-vpn"
import { PrivateTrackers, type Tracker } from "@/components/private-trackers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"

interface Torrent {
  hash: string
  name: string
  state: string
  error: string | null
  private: boolean
  size: number
  done: number
  finished: boolean
  tracker: string | null
  need: { ratio: number | null; minutes: number | null; both: boolean } | null
  need_met: boolean
  seeded_secs: number
  leaving: boolean
  imported: boolean
  uploaded: number
  ratio: number
  rule: { ratio: number | null; minutes: number | null }
  down_bps: number
  up_bps: number
  peers: number
}

interface Listing {
  ok: boolean
  error?: string
  enabled?: boolean
  status?: { interface: string | null; free_bytes: number | null; down_limit_kbps: number; up_limit_kbps: number }
  torrents?: Torrent[]
  trackers?: Tracker[]
}

const STATES: Record<string, string> = {
  finding: "Finding details",
  checking: "Checking files",
  downloading: "Downloading",
  seeding: "Seeding",
  paused: "Paused",
  done: "Finished seeding",
  disk_full: "Waiting for disk space",
  error: "Error",
}

function bytes(n: number) {
  if (!n) return "0 B"
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1000)), 5)
  return `${(n / 1000 ** i).toFixed(i > 2 ? 1 : 0)} ${["B", "kB", "MB", "GB", "TB", "PB"][i]}`
}

function goal(rule: Torrent["rule"]) {
  const parts = [
    rule.ratio !== null && `ratio ${rule.ratio}`,
    rule.minutes !== null && (rule.minutes >= 60 ? `${+(rule.minutes / 60).toFixed(1)} hours` : `${rule.minutes} minutes`),
  ].filter(Boolean)
  return parts.length ? `until ${parts.join(" or ")}` : "with no limit"
}

/** How far a private torrent is with what its tracker asks for. */
function owed(t: Torrent) {
  if (!t.need || !t.finished) return ""
  if (t.need_met) return " · requirement met"
  const hours = Math.floor(t.seeded_secs / 3600)
  const parts = [
    t.need.ratio && `ratio ${t.need.ratio}`,
    t.need.minutes && `${hours} of ${+(t.need.minutes / 60).toFixed(1)} hours`,
  ].filter(Boolean)
  return ` · still needs ${parts.join(t.need.both ? " and " : " or ")}`
}

async function send(method: string, path: string, body?: object) {
  const res = await fetch(`/api/local-torrents${path}`, { method, body: body && JSON.stringify(body) })
  const data = await res.json()
  if (!data.ok) throw new Error(data.error || "That didn't work")
}

export default function LocalTorrentsPage() {
  const { data, mutate } = useSWR<Listing>("/api/local-torrents", (url: string) => fetch(url).then((r) => r.json()), { refreshInterval: 2000 })
  const [magnet, setMagnet] = useState("")
  const [removing, setRemoving] = useState<Torrent | null>(null)
  const [limits, setLimits] = useState<{ down: string; up: string } | null>(null)
  const file = useRef<HTMLInputElement>(null)

  async function run(work: () => Promise<void>, done?: string) {
    try {
      await work()
      if (done) toast.success(done)
      await mutate()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }

  async function addFile(f: File) {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(f)
    })
    await send("POST", "", { torrent: url.slice(url.indexOf(",") + 1) })
  }

  if (!data) return <Skeleton className="h-64 w-full" />

  const header = (
    <div>
      <h1 className="text-3xl font-bold tracking-tight">Local Torrents</h1>
      <p className="text-muted-foreground">Downloaded and seeded by this server, for what debrid can&apos;t get.</p>
    </div>
  )

  if (!data.ok || !data.enabled) {
    return (
      <div className="space-y-6">
        {header}
        {!data.ok && <TorrentVpn />}
        <Card>
          <CardContent className="py-10 text-center text-muted-foreground">
            {data.ok ? <>Local torrents are off. Set <code>LOCAL_TORRENTS_ENABLED=true</code> and restart to use them.</> : data.error}
          </CardContent>
        </Card>
      </div>
    )
  }

  const { status, torrents = [], trackers = [] } = data
  const shown = limits ?? { down: String(status?.down_limit_kbps || ""), up: String(status?.up_limit_kbps || "") }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        {header}
        <DelugeImport onDone={() => mutate()} />
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Add a torrent</CardTitle></CardHeader>
          <CardContent>
            <form className="flex gap-2" onSubmit={(e) => {
              e.preventDefault()
              run(async () => { await send("POST", "", { magnet: magnet.trim() }); setMagnet("") }, "Added")
            }}>
              <Input aria-label="Magnet link" placeholder="magnet:?xt=…" value={magnet} onChange={(e) => setMagnet(e.target.value)} />
              <Button type="submit" disabled={!magnet.trim()}><Plus className="h-4 w-4" /> Add</Button>
              <Button type="button" variant="outline" onClick={() => file.current?.click()}><FileUp className="h-4 w-4" /> File</Button>
              <input ref={file} type="file" accept=".torrent" className="hidden" onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ""
                if (f) run(() => addFile(f), "Added")
              }} />
            </form>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Speed limits (kB/s)</CardTitle></CardHeader>
          <CardContent>
            <form className="flex items-end gap-2" onSubmit={(e) => {
              e.preventDefault()
              run(async () => {
                await send("PUT", "/limits", { down_kbps: Number(shown.down) || 0, up_kbps: Number(shown.up) || 0 })
                setLimits(null)
              }, "Limits set until the next restart")
            }}>
              {(["down", "up"] as const).map((k) => (
                <div key={k} className="flex-1 space-y-1">
                  <Label htmlFor={k}>{k === "down" ? "Download" : "Upload"}</Label>
                  <Input id={k} type="number" min={0} placeholder="No limit" value={shown[k]} onChange={(e) => setLimits({ ...shown, [k]: e.target.value })} />
                </div>
              ))}
              <Button type="submit" variant="outline" disabled={!limits}>Set</Button>
            </form>
          </CardContent>
        </Card>
      </div>

      <p className="text-sm text-muted-foreground">
        {status?.free_bytes != null && <>{bytes(status.free_bytes)} free. </>}
        {status?.interface ? <>All torrent traffic goes through {status.interface}.</> : <>No VPN interface is set, so peers can see this server&apos;s address.</>}
      </p>

      <TorrentVpn />
      <PrivateTrackers trackers={trackers} onChange={() => mutate()} />

      <Card>
        <CardContent className="divide-y">
          {torrents.length === 0 && <p className="py-10 text-center text-muted-foreground">Nothing here yet.</p>}
          {torrents.map((t) => {
            const stopped = t.state === "paused" || t.state === "done"
            return (
              <div key={t.hash} className="flex items-center gap-4 py-4">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium" title={t.name}>{t.name}</span>
                    {t.private && <Badge variant="outline"><Lock className="h-3 w-3" /> Private</Badge>}
                  </div>
                  {!t.finished && <Progress value={t.size ? (t.done / t.size) * 100 : 0} />}
                  <p className="text-sm text-muted-foreground">
                    <span className={t.state === "error" ? "text-destructive" : ""}>{STATES[t.state] ?? t.state}</span>
                    {t.state === "seeding" && !t.need && ` ${goal(t.rule)}`}
                    {t.leaving && ", then removed"}
                    {t.error && `: ${t.error}`}
                    {t.size > 0 && ` · ${t.finished ? bytes(t.size) : `${bytes(t.done)} of ${bytes(t.size)}`}`}
                    {!stopped && t.state !== "finding" && ` · ↓ ${bytes(t.down_bps)}/s · ↑ ${bytes(t.up_bps)}/s · ${t.peers} ${t.peers === 1 ? "peer" : "peers"}`}
                    {` · ratio ${t.ratio.toFixed(2)}`}
                    {owed(t)}
                  </p>
                </div>
                <Button variant="ghost" size="icon" aria-label={`${stopped ? "Resume" : "Pause"} ${t.name}`}
                  onClick={() => run(() => send("POST", `/${t.hash}/${stopped ? "resume" : "pause"}`))}>
                  {stopped ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
                </Button>
                <Button variant="ghost" size="icon" aria-label={`Remove ${t.name}`} onClick={() => setRemoving(t)}><Trash2 className="h-4 w-4" /></Button>
              </div>
            )
          })}
        </CardContent>
      </Card>

      <Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove this torrent?</DialogTitle>
            <DialogDescription>
              {removing?.need && !removing.need_met && <strong className="mb-2 block text-destructive">Its tracker still wants it seeded. Removing it now can count against your account.</strong>}
              {removing?.name}. It stops seeding.{removing?.finished ? removing.imported ? " Its files are still where Deluge put them. They can stay there, or be deleted for good." : " Its files can stay in the library, or be deleted for good." : " What was downloaded so far is deleted."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            {(removing?.finished ? [false, true] : [true]).map((files) => (
              <Button key={String(files)} variant={files ? "destructive" : "outline"} onClick={() => {
                const hash = removing!.hash
                setRemoving(null)
                run(() => send("DELETE", `/${hash}?files=${files}`), "Removed")
              }}>{files ? "Remove and delete files" : "Remove, keep files"}</Button>
            ))}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
