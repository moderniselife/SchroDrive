/**
 * Keeping secrets out of API responses.
 */

/** Settings whose values are credentials. */
export function isSecretKey(key: string): boolean {
  return /(TOKEN|_KEY|KEYS|PASS|SECRET|WEBHOOK|_AUTH|_PROXY)/i.test(key) && !/^(PLEX_MOUNT|TOKEN_RESET)/.test(key);
}

const MASK = "••••";

/** "••••" plus the last 4 characters, enough to recognise which key is set. */
export function maskSecret(value: string): string {
  if (!value) return "";
  return value.length > 8 ? `${MASK}${value.slice(-4)}` : MASK;
}

/** Copy of a config listing with credential values masked. */
export function maskConfigSecrets<T extends Record<string, { value: string }>>(config: T): T {
  const out: Record<string, any> = {};
  for (const [key, entry] of Object.entries(config)) {
    out[key] = isSecretKey(key) && entry?.value ? { ...entry, value: maskSecret(entry.value), secret: true } : entry;
  }
  return out as T;
}

/** Drops credentials sent back still masked, so saving a form never overwrites a real key. */
export function dropMaskedSecrets(updates: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(updates || {})) {
    if (isSecretKey(key) && typeof value === "string" && value.startsWith(MASK)) continue;
    out[key] = value;
  }
  return out;
}

/** cors() origin option from CORS_ORIGINS: unset = no cross-origin access. */
export function corsOrigins(raw: string | undefined): boolean | string[] {
  const value = (raw || "").trim();
  if (!value) return false;
  if (value === "*") return true;
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}
