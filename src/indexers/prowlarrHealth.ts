/** What Prowlarr says is wrong with its own indexers, asked at most every five minutes. @module indexers/prowlarrHealth */

import axios from 'axios';
import { config } from '../core/config';

let last: { at: number; problems: string[] } | null = null;

export async function prowlarrProblems(now = Date.now()): Promise<string[]> {
  if (last && now - last.at < 5 * 60_000) return last.problems;
  let problems: string[];
  try {
    const res = await axios.get(`${config.prowlarrUrl.replace(/\/+$/, '')}/api/v1/health`, { headers: { 'X-Api-Key': config.prowlarrApiKey }, timeout: 8_000 });
    problems = (Array.isArray(res.data) ? res.data : [])
      .filter((h: any) => /indexer/i.test(`${h.source} ${h.message}`))
      .map((h: any) => `Prowlarr: ${h.message}`);
  } catch (err: any) {
    problems = [err?.response?.status === 401 ? 'Prowlarr refused the API key' : 'Prowlarr isn\'t answering'];
  }
  last = { at: now, problems };
  return problems;
}
