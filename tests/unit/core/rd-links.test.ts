import { describe, it, expect, beforeEach } from 'bun:test';
import { mapRDFilesToLinks, listableRDFiles, rdLinkMismatch, archivedRDTorrents, resetRDLinks } from '../../../src/core/rdLinks';
import { archiveCheck } from '../../../src/services/doctor';

const f = (id: number, path: string, selected = 1) => ({ id, path, bytes: 100, selected });

describe('Real-Debrid file to link mapping', () => {
  beforeEach(() => resetRDLinks());

  it('pairs selected files with links in order', () => {
    const r = mapRDFilesToLinks([f(1, '/a.mkv'), f(2, '/a.nfo', 0), f(3, '/b.mkv')], ['L1', 'L2']);
    expect(r.mapped.map((m) => [m.file.id, m.linkIndex])).toEqual([[1, 0], [3, 1]]);
    expect(r.suspectArchive).toBe(false);
  });

  it('hides a season pack that RD served as one .rar, and reports it', async () => {
    const files = Array.from({ length: 150 }, (_, i) => f(i, `/Family Guy/e${i}.avi`));
    let checks = 0; const warnings: string[] = [];
    const check = async () => { checks++; return { filename: 'Family Guy.rar' }; };
    expect(await listableRDFiles('T1', 'Family Guy', files, ['L'], check, (m) => warnings.push(m))).toEqual([]);
    expect(await listableRDFiles('T1', 'Family Guy', files, ['L'], check, (m) => warnings.push(m))).toEqual([]);
    expect(checks).toBe(1);
    expect(warnings.length).toBe(1);
    expect([...archivedRDTorrents().values()]).toEqual(['Family Guy']);
    expect(archiveCheck(archivedRDTorrents())[0].status).toBe('warn');
  });

  it('keeps the first file when the single link is really that file, or the check fails', async () => {
    const files = [f(1, '/ep1.mkv'), f(2, '/ep2.mkv')];
    const notArchive = await listableRDFiles('T2', 'x', files, ['L'], async () => ({ filename: 'ep1.mkv' }), () => {});
    expect(notArchive.map((m) => m.file.id)).toEqual([1]);
    const failed = await listableRDFiles('T3', 'y', files, ['L2'], async () => { throw new Error('429'); }, () => {});
    expect(failed.map((m) => m.file.id)).toEqual([1]);
    expect(archivedRDTorrents().size).toBe(0);
  });

  it('spots a link that serves a different file than listed', () => {
    expect(rdLinkMismatch('e1.avi', 166668288, { filename: 'Family Guy.rar', filesize: 26623760485 })).toContain('archive');
    expect(rdLinkMismatch('e1.mkv', 1_000_000_000, { filename: 'e2.mkv', filesize: 700_000_000 })).toContain('different file');
    expect(rdLinkMismatch('e1.mkv', 1_000_000_000, { filename: 'e1.mkv', filesize: 1_000_000_000 })).toBeNull();
    expect(rdLinkMismatch('pack.rar', 10, { filename: 'pack.rar', filesize: 10 })).toBeNull();
    expect(archiveCheck(new Map())).toEqual([]);
  });
});
