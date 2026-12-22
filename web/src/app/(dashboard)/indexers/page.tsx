"use client"

import { useMemo, useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { Download, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"

type Kind = "public" | "semi-private" | "private"
interface Setting { name: string; type: string; label: string; value: unknown; options?: Record<string, string>; secret: boolean }
interface Indexer {
  id: string
  name: string
  type: Kind | null
  enabled: boolean
  url: string
  links: string[]
  settings: Setting[]
  state: "ok" | "untested" | "failing" | "resting" | "off" | "gone"
  error: string | null
  last_ok: number | null
  last_results: number | null
  retry_at: number | null
}
interface Available { id: string; name: string; description: string; type: Kind; language: string; links: string[]; settings: Setting[]; note: string | null }
interface Listing { ok: boolean; error?: string; indexers: Indexer[]; problems: string[]; prowlarr: boolean }
interface Imported { added: string[]; needs_login: string[]; already: string[]; not_available: string[] }

interface Reply { ok?: boolean; error?: string; results?: number; import?: Imported }

const KINDS: Record<Kind, string> = { public: "Public", "semi-private": "Semi-private", private: "Private" }
const STATES: Record<Indexer["state"], [string, "default" | "secondary" | "destructive" | "outline"]> = {
  ok: ["Working", "default"], untested: ["Not tried yet", "outline"], failing: ["Failing", "destructive"],
  resting: ["Failing", "destructive"], off: ["Off", "secondary"], gone: ["Gone", "destructive"],
}
const get = (url: string) => fetch(url).then((r) => r.json())
const send = (path: string, method: string, body?: unknown) =>
  fetch(`/api/indexers${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }).then((r) => r.json()).catch(() => null)

export default function IndexersPage() {
  const { data, mutate, isLoading } = useSWR<Listing>("/api/indexers", get, { refreshInterval: 15_000 })
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<Indexer | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const list = data?.indexers ?? []

  async function run(key: string, work: () => Promise<Reply | null>, done?: (r: Reply) => string | undefined) {
    setBusy(key)
    const res = await work()
    setBusy(null)
    if (!res?.ok) toast.error(res?.error || "That didn't work")
    else { const said = done?.(res); if (said) toast.success(said) }
    void mutate()
  }

  const importProwlarr = () => run("import", () => send("/import", "POST"), (r) => {
    const i = r.import!
    if (i.needs_login.length) toast.info(`${i.needs_login.join(", ")}: Prowlarr doesn't give passwords out, so type those in here, then switch them on.`, { duration: 15_000 })
    if (i.not_available.length) toast.warning(`Not available here: ${i.not_available.join(", ")}`, { duration: 15_000 })
    return i.added.length ? `Added ${i.added.join(", ")}` : "Nothing new to add"
  })
  const test = (i: Indexer) => run(i.id, async () => {
    const r = await send(`/${i.id}/test`, "POST")
    return r?.error ? { ok: false, error: r.error } : r
  }, (r) => `${i.name} works: ${r.results} releases`)

  if (isLoading) return <div className="space-y-4"><Skeleton className="h-10 w-48" /><Skeleton className="h-64" /></div>

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Indexers</h1>
          <p className="text-muted-foreground">Tracker sites SchroDrive searches itself, without Prowlarr or Jackett.</p>
        </div>
        <div className="flex gap-2">
          {data?.prowlarr && (
            <Button variant="outline" disabled={busy === "import"} onClick={importProwlarr}>
              <Download className="mr-2 h-4 w-4" />Bring over from Prowlarr
            </Button>
          )}
          <Button onClick={() => setAdding(true)}><Plus className="mr-2 h-4 w-4" />Add indexer</Button>
        </div>
      </div>

      {data?.error && <p role="alert" className="text-sm text-destructive">{data.error}</p>}
      {data?.problems?.filter((p) => p.startsWith("Prowlarr")).map((p) => <p key={p} role="alert" className="rounded-md border border-destructive/50 p-3 text-sm">{p}</p>)}

      <Card>
        <CardHeader>
          <CardTitle>Yours</CardTitle>
          {list.length === 0 && <CardDescription>None yet. Add a few public ones, and any private trackers you belong to.</CardDescription>}
        </CardHeader>
        <CardContent className="divide-y">
          {list.map((i) => {
            const [label, look] = STATES[i.state]
            return (
              <div key={i.id} className="flex flex-wrap items-center gap-3 py-3">
                <Switch checked={i.enabled} aria-label={`Search ${i.name}`} disabled={i.state === "gone"} onCheckedChange={(enabled) => run(i.id, () => send(`/${i.id}`, "PUT", { enabled }))} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{i.name}</span>
                    {i.type && i.type !== "public" && <Badge variant="outline">{KINDS[i.type]}</Badge>}
                    <Badge variant={look}>{label}</Badge>
                  </div>
                  <p className="text-sm break-words text-muted-foreground">
                    {i.error && i.enabled ? i.error : i.last_ok ? `Last searched ${new Date(i.last_ok).toLocaleString()}` : i.url}
                    {i.retry_at && i.enabled ? `. Trying again at ${new Date(i.retry_at).toLocaleTimeString()}` : ""}
                  </p>
                </div>
                <Button variant="outline" size="sm" disabled={busy === i.id || i.state === "gone"} onClick={() => test(i)}>
                  <RefreshCw className={`mr-2 h-4 w-4 ${busy === i.id ? "animate-spin" : ""}`} />Test
                </Button>
                <Button variant="ghost" size="icon" aria-label={`Set up ${i.name}`} disabled={i.state === "gone"} onClick={() => setEditing(i)}><Settings2 className="h-4 w-4" /></Button>
                <Button variant="ghost" size="icon" aria-label={`Remove ${i.name}`} onClick={() => run(i.id, () => send(`/${i.id}`, "DELETE"), () => `Removed ${i.name}`)}><Trash2 className="h-4 w-4" /></Button>
              </div>
            )
          })}
        </CardContent>
      </Card>

      {adding && <Add have={new Set(list.map((i) => i.name))} onClose={() => setAdding(false)} onChange={() => void mutate()} />}
      {editing && (
        <SetUp key={editing.id} title={editing.name} links={editing.links} url={editing.url} settings={editing.settings} action="Save and test" onClose={() => setEditing(null)}
          onSave={async (url, settings) => {
            const r = await send(`/${editing.id}`, "PUT", { url, settings })
            void mutate()
            return r?.ok ? r.indexer.error : r?.error || "That didn't work"
          }} />
      )}
    </div>
  )
}

function Add({ have, onClose, onChange }: { have: Set<string>; onClose: () => void; onChange: () => void }) {
  const { data, isLoading } = useSWR<{ ok: boolean; error?: string; available: Available[] }>("/api/indexers/available", get, { revalidateOnFocus: false })
  const [text, setText] = useState("")
  const [kind, setKind] = useState<Kind | "all">("public")
  const [chosen, setChosen] = useState<Available | null>(null)
  const shown = useMemo(() => {
    const q = text.trim().toLowerCase()
    return (data?.available ?? []).filter((a) => (kind === "all" || a.type === kind) && (!q || a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)))
  }, [data, text, kind])

  if (chosen) {
    return (
      <SetUp title={chosen.name} note={chosen.note} links={chosen.links} url={chosen.links[0]} settings={chosen.settings} action="Add" onClose={onClose}
        onSave={async (url, settings) => {
          const r = await send("", "POST", { definition: chosen.id, url, settings })
          onChange()
          if (r?.ok && r.indexer.error) toast.warning(`${chosen.name} was added but isn't working: ${r.indexer.error}`, { duration: 12_000 })
          else if (r?.ok) toast.success(`${chosen.name} works: ${r.indexer.last_results} releases`)
          return r?.ok ? null : r?.error || "That didn't work"
        }} />
    )
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add an indexer</DialogTitle>
          <DialogDescription>{data?.available ? `${data.available.length} trackers, kept up to date by the Prowlarr community.` : "Getting the list of trackers…"}</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input autoFocus aria-label="Find a tracker" placeholder="Find a tracker" value={text} onChange={(e) => setText(e.target.value)} />
          <Select value={kind} onValueChange={(v) => setKind(v as Kind | "all")}>
            <SelectTrigger className="w-40" aria-label="Kind of tracker"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(KINDS).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {data?.error && <p role="alert" className="text-sm text-destructive">{data.error}</p>}
        <div className="max-h-[50vh] divide-y overflow-y-auto">
          {isLoading && <Skeleton className="h-48" />}
          {data?.available && shown.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">No tracker matches.</p>}
          {shown.map((a) => (
            <button key={a.id} type="button" className="flex w-full items-center gap-3 px-1 py-2 text-left hover:bg-muted focus-visible:bg-muted" onClick={() => setChosen(a)}>
              <span className="min-w-0 flex-1">
                <span className="font-medium">{a.name}</span>
                <span className="block text-sm text-muted-foreground">{a.description}</span>
                {a.note && <span className="block text-sm text-destructive">{a.note}</span>}
              </span>
              {have.has(a.name) && <Badge variant="secondary">Added</Badge>}
              <Badge variant="outline">{a.language}</Badge>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function SetUp({ title, note, links, url, settings, action, onSave, onClose }: {
  title: string; note?: string | null; links: string[]; url: string; settings: Setting[]; action: string
  onSave: (url: string, settings: Record<string, unknown>) => Promise<string | null>; onClose: () => void
}) {
  const [site, setSite] = useState(url)
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(settings.map((s) => [s.name, s.value])))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (name: string, v: unknown) => setValues((o) => ({ ...o, [name]: v }))

  async function save() {
    setBusy(true)
    setError(null)
    const failed = await onSave(site, values)
    setBusy(false)
    if (failed) setError(failed)
    else onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{note ?? "It is tried as soon as you save."}</DialogDescription>
        </DialogHeader>
        <form id="indexer" className="max-h-[55vh] space-y-4 overflow-y-auto px-1" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <div className="space-y-1">
            <Label htmlFor="ix-url">Site address</Label>
            <Input id="ix-url" list="ix-links" value={site} onChange={(e) => setSite(e.target.value)} />
            <datalist id="ix-links">{links.map((l) => <option key={l} value={l} />)}</datalist>
          </div>
          {settings.map((s) => {
            const id = `ix-${s.name}`
            if (s.type === "checkbox") {
              return (
                <div key={s.name} className="flex items-center gap-2">
                  <Switch id={id} checked={values[s.name] === true || values[s.name] === "true"} onCheckedChange={(v) => set(s.name, v)} />
                  <Label htmlFor={id}>{s.label}</Label>
                </div>
              )
            }
            return (
              <div key={s.name} className="space-y-1">
                <Label htmlFor={id}>{s.label}</Label>
                {s.type === "select" && s.options ? (
                  <Select value={String(values[s.name] ?? "")} onValueChange={(v) => set(s.name, v)}>
                    <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{Object.entries(s.options).map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}</SelectContent>
                  </Select>
                ) : (
                  <Input id={id} type={s.secret ? "password" : "text"} autoComplete="off" value={String(values[s.name] ?? "")} onChange={(e) => set(s.name, e.target.value)} />
                )}
              </div>
            )
          })}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="indexer" disabled={busy}>{busy ? "Trying it…" : action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
