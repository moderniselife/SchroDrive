import { afterEach, describe, expect, test } from 'bun:test';
import { resolveRDDownloadUrl } from '../../../src/services/webdavBridge';
import { axiosIPv4 } from '../../../src/core/httpClient';
import { resetRDLinks } from '../../../src/core/rdLinks';

const realGet = axiosIPv4.get, realPost = axiosIPv4.post;
afterEach(() => { (axiosIPv4 as any).get = realGet; (axiosIPv4 as any).post = realPost; resetRDLinks(); });

describe('pressing Play on a Real-Debrid file', () => {
  test('uses the link stored with the file list: one API call, not two', async () => {
    const calls: string[] = [];
    (axiosIPv4 as any).get = async (url: string) => { calls.push('GET ' + url.split('/rest/1.0')[1]); return { data: { links: ['L0', 'L1'] } }; };
    (axiosIPv4 as any).post = async (url: string) => { calls.push('POST ' + url.split('/rest/1.0')[1]); return { data: { download: 'https://cdn/x.mkv', filename: 'e2.mkv', filesize: 100 } }; };
    const url = await resolveRDDownloadUrl(`t-${Date.now()}`, 1, { name: 'e2.mkv', size: 100, link: 'L1' });
    expect(url).toBe('https://cdn/x.mkv');
    expect(calls).toEqual(['POST /unrestrict/link']);
  });

  test('falls back to asking RD when the stored link fails', async () => {
    const id = `t-${Date.now()}-b`;
    const calls: string[] = [];
    let fail = true;
    (axiosIPv4 as any).get = async () => { calls.push('info'); return { data: { links: ['NEW0'] } }; };
    (axiosIPv4 as any).post = async (_u: string, params: URLSearchParams) => {
      calls.push('unrestrict ' + params.get('link'));
      if (fail) { fail = false; throw Object.assign(new Error('hoster_unavailable'), { response: { status: 503 } }); }
      return { data: { download: 'https://cdn/y.mkv', filename: 'a.mkv', filesize: 5 } };
    };
    await resolveRDDownloadUrl(id, 0, { name: 'a.mkv', size: 5, link: 'OLD0' }).catch(() => null);
    const url = await resolveRDDownloadUrl(id, 0, { name: 'a.mkv', size: 5, link: 'OLD0' });
    expect(url).toBe('https://cdn/y.mkv');
    expect(calls).toEqual(['unrestrict OLD0', 'info', 'unrestrict NEW0']);
  });
});
