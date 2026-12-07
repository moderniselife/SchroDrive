"use client"

import { useCallback, useEffect, useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertCircle, AlertTriangle, CheckCircle2, HeartPulse, Loader2, RefreshCw } from "lucide-react"

interface Check { area: string; status: "ok" | "warn" | "fail"; summary: string; fix?: string }
interface Repair { at: string; file: string; reason: string; rescanned: boolean }
interface Playback {
  warm: { lastPassAt: string | null; warmed: number; checked: number; failed: number; repaired: number; viewersWithOnDeck: number }
  heal?: { at: string | null; items: number; folders: number; full: boolean }
  prewarm?: { scope: string; total: number; done: number; failed: number; pausedForSpace: boolean; pausedForPlayback?: boolean; lastFile: string | null }
  repairs: Repair[]
  update: { safe: boolean; reason: string }
}

const ORDER = { fail: 0, warn: 1, ok: 2 } as const
const ICON = {
  fail: <AlertCircle className="h-4 w-4 text-red-500 shrink-0" />,
  warn: <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />,
  ok: <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />,
}

function ago(iso: string | null) {
  if (!iso) return "not yet"
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000)
  return mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`
}

export default function HealthPage() {
  const [checks, setChecks] = useState<Check[] | null>(null)
  const [playback, setPlayback] = useState<Playback | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)

  const load = useCallback(async () => {
    setRunning(true)
    setError(null)
    try {
      const [d, p] = await Promise.all([fetch("/api/doctor").then((r) => r.json()), fetch("/api/playback").then((r) => r.json())])
      if (d.ok === false && !d.checks) throw new Error(d.error || "Backend unreachable")
      setChecks((d.checks as Check[]).sort((a, b) => ORDER[a.status] - ORDER[b.status]))
      if (p.warm) setPlayback(p)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setRunning(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const fails = checks?.filter((c) => c.status === "fail").length ?? 0
  const warns = checks?.filter((c) => c.status === "warn").length ?? 0

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2"><HeartPulse className="h-6 w-6" /> Health</h1>
          <p className="text-muted-foreground">Everything SchröDrive needs for reliable playback, checked live.</p>
        </div>
        <Button onClick={load} disabled={running} variant="outline">
          {running ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
          Check again
        </Button>
      </div>

      {error && (
        <Card className="border-red-500/40"><CardContent className="pt-6 text-sm">Couldn&apos;t reach SchröDrive: {error}</CardContent></Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Setup check</CardTitle>
          <CardDescription>
            {checks ? (fails || warns ? `${fails} problem(s), ${warns} warning(s)` : "Everything looks good") : "Running checks…"}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {!checks && !error && [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
          {checks?.map((c, i) => (
            <div key={i} className="flex gap-3 items-start border-b last:border-0 pb-3 last:pb-0">
              {ICON[c.status]}
              <div className="min-w-0">
                <p className="text-sm"><span className="font-medium">{c.area}:</span> {c.summary}</p>
                {c.fix && <p className="text-sm text-muted-foreground mt-0.5">{c.fix}</p>}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Warm-up</CardTitle>
            <CardDescription>Last pass {ago(playback?.warm.lastPassAt ?? null)}</CardDescription>
          </CardHeader>
          <CardContent>
            {playback ? (
              <dl className="grid grid-cols-2 gap-y-2 text-sm">
                <dt className="text-muted-foreground">Ready to play instantly</dt><dd className="text-right font-medium">{playback.warm.warmed}</dd>
                <dt className="text-muted-foreground">Random titles checked</dt><dd className="text-right font-medium">{playback.warm.checked}</dd>
                <dt className="text-muted-foreground">Couldn&apos;t be read</dt><dd className="text-right font-medium">{playback.warm.failed}</dd>
                <dt className="text-muted-foreground">Sent to Plex to rescan</dt><dd className="text-right font-medium">{playback.warm.repaired}</dd>
                <dt className="text-muted-foreground">Users with something on deck</dt><dd className="text-right font-medium">{playback.warm.viewersWithOnDeck}</dd>
                {playback.heal?.at ? (<>
                  <dt className="text-muted-foreground">Unavailable in Plex at last check</dt><dd className="text-right font-medium">{playback.heal.items.toLocaleString()}{playback.heal.items ? ` (${playback.heal.folders} folders rescanned)` : ""}</dd>
                </>) : null}
              </dl>
            ) : <Skeleton className="h-28 w-full" />}
            {playback?.prewarm && playback.prewarm.scope !== "off" && playback.prewarm.total > 0 ? (
              <div className="mt-4 space-y-1 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">Every title&apos;s start cached</span><span className="font-medium">{playback.prewarm.done.toLocaleString()} / {playback.prewarm.total.toLocaleString()}</span></div>
                <div className="h-2 w-full overflow-hidden rounded bg-muted"><div className="h-full bg-primary" style={{ width: `${Math.min(100, (100 * playback.prewarm.done) / playback.prewarm.total)}%` }} /></div>
                {playback.prewarm.pausedForSpace ? <p className="text-amber-600">Paused: the cache disk is nearly full</p> : playback.prewarm.pausedForPlayback ? <p className="text-muted-foreground">Paused while someone is watching</p> : null}
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Updates</CardTitle>
            <CardDescription>Whether restarting SchröDrive now would interrupt anyone</CardDescription>
          </CardHeader>
          <CardContent>
            {playback ? (
              <Badge variant={playback.update.safe ? "secondary" : "outline"}>
                {playback.update.safe ? "Safe to update" : `Holding updates: ${playback.update.reason}`}
              </Badge>
            ) : <Skeleton className="h-8 w-48" />}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Recently unreadable files</CardTitle>
          <CardDescription>Files the warm-up or spot checks couldn&apos;t read; Plex is asked to rescan their folders</CardDescription>
        </CardHeader>
        <CardContent>
          {!playback ? <Skeleton className="h-16 w-full" /> : playback.repairs.length === 0 ? (
            <p className="text-sm text-muted-foreground">None. Every file checked so far could be read.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {playback.repairs.map((r, i) => (
                <li key={i} className="flex flex-wrap gap-x-3 gap-y-1 border-b last:border-0 pb-2">
                  <span className="font-medium break-all">{r.file.split("/").pop()}</span>
                  <span className="text-muted-foreground">{r.reason} · {ago(r.at)}{r.rescanned ? " · rescan requested" : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
