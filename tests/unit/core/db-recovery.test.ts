import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Database } from 'bun:sqlite';
import { openDatabaseSafely, backupDatabase, backupDir } from '../../../src/core/db';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'schro-db-'));

describe('database recovery', () => {
  it('keeps one backup a day and only the newest seven', () => {
    const dir = tmp(); const dbPath = path.join(dir, 'schrodrive.db');
    const d = new Database(dbPath, { create: true }); d.exec('create table t(x); insert into t values (42)');
    for (let day = 1; day <= 9; day++) expect(backupDatabase(d, dbPath, new Date(Date.UTC(2026, 0, day)))).not.toBeNull();
    expect(backupDatabase(d, dbPath, new Date(Date.UTC(2026, 0, 9)))).toBeNull();
    const files = fs.readdirSync(backupDir(dbPath)).sort();
    expect(files.length).toBe(7);
    expect(files[0]).toBe('schrodrive-2026-01-03.db');
    d.close();
  });

  it('restores the newest backup when the database is damaged', () => {
    const dir = tmp(); const dbPath = path.join(dir, 'schrodrive.db');
    const d = new Database(dbPath, { create: true }); d.exec('create table t(x); insert into t values (42)');
    backupDatabase(d, dbPath, new Date(Date.UTC(2026, 0, 1)));
    d.close();
    fs.writeFileSync(dbPath, Buffer.alloc(8192, 7)); // garbage
    const opened = openDatabaseSafely(dbPath);
    expect((opened.query('select x from t').get() as any).x).toBe(42);
    opened.close();
    expect(fs.readdirSync(dir).some((f) => f.startsWith('schrodrive.db.corrupt-'))).toBe(true);
  });

  it('starts empty when there is no backup', () => {
    const dir = tmp(); const dbPath = path.join(dir, 'schrodrive.db');
    fs.writeFileSync(dbPath, Buffer.alloc(8192, 7));
    const opened = openDatabaseSafely(dbPath);
    expect(opened.query("select count(*) c from sqlite_master").get()).toEqual({ c: 0 });
    opened.close();
  });
});
