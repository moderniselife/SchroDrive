"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"

export interface Tracker {
  host: string
  name: string
  ratio: number | null
  minutes: number | null
  both: boolean
  keep_ratio: number | null
  uploaded: number
  downloaded: number
  overall: number | null
  torrents: number
  owing: number
  recovering: boolean
}

const GB = 1e9
const overall = (t: Tracker) => t.overall?.toFixed(2) ?? "–"

function asks(t: Tracker) {
  const parts = [t.ratio && `ratio ${t.ratio}`, t.minutes && `${+(t.minutes / 60).toFixed(1)} hours`].filter(Boolean)
  return parts.length ? `Each torrent: ${parts.join(t.both ? " and " : " or ")}` : "No requirement set, so its torrents seed by the server's rule"
}

/** What each private tracker asks for, and how we stand there. */
export function PrivateTrackers({ trackers, onChange }: { trackers: Tracker[]; onChange: () => void }) {
  const [editing, setEditing] = useState<Tracker | null>(null)
  if (trackers.length === 0) return null
  return (
    <Card>
      <CardHeader><CardTitle>Private trackers</CardTitle></CardHeader>
      <CardContent className="divide-y">
        {trackers.map((t) => (
          <div key={t.host} className="flex items-center gap-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate font-medium">{t.name}</span>
                {t.recovering && <Badge variant="destructive">Ratio low, seeding everything</Badge>}
              </div>
              <p className="text-sm text-muted-foreground">
                {asks(t)}. Overall ratio {overall(t)}{t.keep_ratio ? `, kept above ${t.keep_ratio}` : ""} · {t.torrents} {t.torrents === 1 ? "torrent" : "torrents"}
                {t.owing > 0 && ` · ${t.owing} still owed`}
              </p>
            </div>
            <Button variant="outline" size="sm" aria-label={`Set what ${t.name} asks for`} onClick={() => setEditing(t)}>Set</Button>
          </div>
        ))}
      </CardContent>
      {editing && <Edit key={editing.host} tracker={editing} onClose={() => setEditing(null)} onChange={onChange} />}
    </Card>
  )
}

function Edit({ tracker, onClose, onChange }: { tracker: Tracker; onClose: () => void; onChange: () => void }) {
  const [f, setF] = useState({
    name: tracker.name,
    ratio: tracker.ratio?.toString() ?? "",
    hours: tracker.minutes ? String(+(tracker.minutes / 60).toFixed(2)) : "",
    keep: tracker.keep_ratio?.toString() ?? "",
    up: "",
    down: "",
  })
  const [both, setBoth] = useState(tracker.both)
  const num = (s: string) => (s.trim() === "" ? null : Number(s))

  async function save() {
    const hours = num(f.hours)
    const [up, down] = [num(f.up), num(f.down)]
    const res = await fetch(`/api/local-torrents/trackers/${encodeURIComponent(tracker.host)}`, {
      method: "PUT",
      body: JSON.stringify({
        name: f.name, ratio: num(f.ratio), minutes: hours === null ? null : hours * 60, both, keep_ratio: num(f.keep),
        ...(up === null ? {} : { site_up: up * GB }), ...(down === null ? {} : { site_down: down * GB }),
      }),
    }).then((r) => r.json()).catch(() => null)
    if (!res?.ok) { toast.error(res?.error || "That didn't work"); return }
    toast.success("Saved")
    onChange()
    onClose()
  }

  const field = (key: keyof typeof f, label: string, placeholder = "") => (
    <div className="space-y-1">
      <Label htmlFor={`tracker-${key}`}>{label}</Label>
      <Input id={`tracker-${key}`} type={key === "name" ? "text" : "number"} min={0} step="any" placeholder={placeholder} value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />
    </div>
  )

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{tracker.host}</DialogTitle>
          <DialogDescription>Copy these from the tracker&apos;s rules. Torrents seed until they are met, even if Radarr or Sonarr removes them earlier.</DialogDescription>
        </DialogHeader>
        <form id="tracker" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save() }}>
          {field("name", "Name")}
          <div className="grid grid-cols-2 gap-3">
            {field("ratio", "Ratio for each torrent", "None")}
            {field("hours", "Hours to seed each torrent", "None")}
          </div>
          <div className="flex items-center gap-2">
            <Switch id="tracker-both" checked={both} onCheckedChange={setBoth} />
            <Label htmlFor="tracker-both">Both are needed (otherwise either is enough)</Label>
          </div>
          {field("keep", "Overall ratio to stay above", "None")}
          <div className="grid grid-cols-2 gap-3">
            {field("up", "Uploaded on the site now (GB)", "Leave as it is")}
            {field("down", "Downloaded on the site now (GB)", "Leave as it is")}
          </div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="tracker">Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
