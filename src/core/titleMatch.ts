/**
 * Whether a torrent name looks like the given title. Punctuation and case are
 * ignored ("The Powerpuff Girls" matches "The.Powerpuff.Girls.2016.S01") and
 * whole words must line up, so "Cars" doesn't match "Oscars".
 */
export function normaliseTitle(s: string): string {
  return ` ${String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
}

export function titleMatchesTorrent(title: string, torrentName: string | undefined | null): boolean {
  const a = normaliseTitle(title);
  const b = normaliseTitle(torrentName || "");
  if (a.trim() === "" || b.trim() === "") return false;
  return b.includes(a) || a.includes(b);
}
