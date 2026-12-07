import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { getDb, pruneRepeatedReviewAudit, backupBlacklistEntry, removeBlacklistBackupEntry, syncBlacklistBackup } from '../../../src/core/db';
import { recordOrganizerReview, listOrganizerReviewAudit } from '../../../src/services/organizerReview';

const parsed = (reason: string) => ({ status: 'ambiguous', extension: 'mkv', sourceBasename: 'x.mkv', confidence: 0.4, reason }) as any;

describe('organizer review audit', () => {
  test('re-checking an unresolved file does not add a row each pass', () => {
    const src = `/m/test-${Date.now()}-${Math.random()}.mkv`;
    const first = recordOrganizerReview(src, parsed('a'));
    recordOrganizerReview(src, parsed('a'));
    recordOrganizerReview(src, parsed('a'));
    expect(listOrganizerReviewAudit(first.id).length).toBe(1);
    recordOrganizerReview(src, parsed('b'));
    expect(listOrganizerReviewAudit(first.id).length).toBe(2);
  });

  test('repeated rows from older versions are cleaned up', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE organizer_reviews (id TEXT PRIMARY KEY);
      CREATE TABLE organizer_review_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, review_id TEXT, action TEXT, payload_json TEXT, created_at TEXT);`);
    db.exec(`INSERT INTO organizer_reviews VALUES ('r1')`);
    const ins = db.prepare(`INSERT INTO organizer_review_audit (review_id, action, payload_json, created_at) VALUES (?, ?, ?, '')`);
    for (let i = 0; i < 1500; i++) ins.run('r1', 'recorded', '{"a":1}');
    ins.run('r1', 'accepted', null);
    ins.run('r1', 'recorded', '{"a":2}');
    expect(pruneRepeatedReviewAudit(db as any)).toBe(1499);
    const left = db.query(`SELECT action, payload_json FROM organizer_review_audit ORDER BY id`).all();
    expect(left).toEqual([{ action: 'recorded', payload_json: '{"a":1}' }, { action: 'accepted', payload_json: null }, { action: 'recorded', payload_json: '{"a":2}' }]);
  });
});

describe('blacklist backup', () => {
  test('follows removals, so a recovery cannot bring them back', () => {
    const name = `t-${Date.now()}-${Math.random()}`;
    const count = () => (getDb().prepare('SELECT count(*) n FROM blacklist_backup WHERE name = ?').get(name) as any).n;
    backupBlacklistEntry(name, 'r', 'p', Date.now(), '{}');
    expect(count()).toBe(1);
    removeBlacklistBackupEntry(name.toUpperCase());
    expect(count()).toBe(0);
    backupBlacklistEntry(name, 'r', 'p', Date.now(), '{}');
    const others = (getDb().prepare('SELECT name FROM blacklist_backup').all() as any[]).map((r) => r.name).filter((n) => n !== name);
    syncBlacklistBackup(others);
    expect(count()).toBe(0);
  });
});
