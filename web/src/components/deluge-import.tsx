"use client"

import { useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"

interface Result { hash: string; name: string; result: string; reason?: string }
interface Import { running: boolean; total: number; results: Result[]; error?: string }

const WORDS: Record<string, string> = {
  ready: "Ready to import",
  imported: "Imported",
  already: "Already here",
  unfinished: "Not finished",
  missing: "Files not found",
  failed: "Can't import",
}

const URL = "/api/local-torrents/import"

/** Moves finished torrents over from Deluge: check first, then import. */
export function DelugeImport({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState({ config: "", from: "", to: "" })
  const [checked, setChecked] = useState<Result[] | null>(null)
  const [started, setStarted] = useState(false)
  const [busy, setBusy] = useState(false)
  const { data } = useSWR<{ import: Import | null }>(open && started ? URL : null, (u: string) => fetch(u).then((r) => r.json()), { refreshInterval: 1000 })
  const status = started ? data?.import : null
  const results = status?.results ?? checked
  const ready = checked?.filter((r) => r.result === "ready").length ?? 0
  const counts = Object.entries((results ?? []).reduce<Record<string, number>>((n, r) => ({ ...n, [r.result]: (n[r.result] ?? 0) + 1 }), {}))
  const problems = (results ?? []).filter((r) => r.reason)

  async function send(dry_run: boolean) {
    setBusy(true)
    try {
      const res = await fetch(URL, { method: "POST", body: JSON.stringify({ ...form, dry_run }) })
      const body = await res.json()
      if (!body.ok) throw new Error(body.error || "That didn't work")
      if (dry_run) setChecked(body.results)
      else setStarted(true)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function change(next: boolean) {
    setOpen(next)
    if (!next) { setChecked(null); setStarted(false); onDone() }
  }

  const field = (key: keyof typeof form, label: string, placeholder: string) => (
    <div className="space-y-1">
      <Label htmlFor={`deluge-${key}`}>{label}</Label>
      <Input id={`deluge-${key}`} placeholder={placeholder} value={form[key]} disabled={started}
        onChange={(e) => { setForm({ ...form, [key]: e.target.value }); setChecked(null) }} />
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild><Button variant="outline">Import from Deluge</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import from Deluge</DialogTitle>
          <DialogDescription>
            Seeds what Deluge has finished, from the files where they are now, with its upload totals and labels. Nothing is downloaded again and Deluge&apos;s folder isn&apos;t changed.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {field("config", "Deluge's config folder, as SchröDrive sees it", "/deluge")}
          {field("from", "Downloads folder in Deluge (if the path is different there)", "/downloads")}
          {field("to", "The same folder in SchröDrive", "/mnt/media/downloads")}
        </div>
        {status && <Progress value={status.total ? (status.results.length / status.total) * 100 : 0} />}
        {results && (
          <div className="space-y-2 text-sm" aria-live="polite">
            <p>{counts.map(([k, n]) => `${WORDS[k] ?? k}: ${n}`).join(" · ") || "Deluge has no torrents."}</p>
            {problems.length > 0 && (
              <ul className="max-h-40 space-y-1 overflow-y-auto text-muted-foreground">
                {problems.map((r) => <li key={r.hash} className="break-words"><span className="text-foreground">{r.name}</span>: {r.reason}</li>)}
              </ul>
            )}
            {status?.error && <p className="text-destructive">{status.error}</p>}
          </div>
        )}
        <DialogFooter>
          {started ? (
            <Button onClick={() => change(false)}>{status?.running ? "Close, keep importing" : "Done"}</Button>
          ) : (
            <>
              <Button variant="outline" disabled={busy || !form.config.trim()} onClick={() => send(true)}>Check</Button>
              <Button disabled={busy || ready === 0} onClick={() => send(false)}>{ready ? `Import ${ready}` : "Import"}</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
