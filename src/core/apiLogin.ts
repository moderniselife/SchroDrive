/**
 * SchroDrive — A login for the API
 *
 * With SCHRODRIVE_API_KEY set, everything under /api needs that key: as `X-Api-Key`, as
 * `Authorization: Bearer`, or as the password of a browser's sign-in box. Not set, the API is
 * open to whoever can reach it, as it always was.
 *
 * @module core/apiLogin
 */

import crypto from 'crypto';
import type { RequestHandler } from 'express';

/** Whether these headers carry the key. */
export function hasKey(headers: { authorization?: string; 'x-api-key'?: string | string[] }, key: string): boolean {
  const auth = headers.authorization ?? '';
  const [kind, value = ''] = auth.split(/\s+(.*)/s);
  const given = [String(headers['x-api-key'] ?? '')];
  if (/^bearer$/i.test(kind)) given.push(value.trim());
  if (/^basic$/i.test(kind)) given.push(Buffer.from(value, 'base64').toString().split(/:(.*)/s)[1] ?? '');
  const digest = (s: string) => crypto.createHash('sha256').update(s).digest();
  return given.some((g) => g !== '' && crypto.timingSafeEqual(digest(g), digest(key)));
}

/** Says only yes or no, and Watchtower's script asks it without a key. */
const OPEN = new Set(['/api/update-safe']);

export function apiLogin(key: string, webhookHasLogin: boolean): RequestHandler {
  return (req, res, next) => {
    // A path in capitals reaches the same route
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const guarded = (path === '/api' || path.startsWith('/api/')) || (path.startsWith('/webhook') && !webhookHasLogin);
    if (!key || !guarded || OPEN.has(path) || hasKey(req.headers as any, key)) return next();
    res.status(401).json({ ok: false, error: 'SchroDrive needs its API key (SCHRODRIVE_API_KEY)' });
  };
}
