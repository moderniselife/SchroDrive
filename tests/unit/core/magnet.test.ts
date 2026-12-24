import { expect, test } from 'bun:test';
import { magnetFromHash } from '../../../src/core/magnet';

const hash = '151e1e93c1a803b11acf05f888239d3691f41e87';

test('a magnet made from a hash says its name and where to look', () => {
  const m = new URL(magnetFromHash(hash, 'Show S01E01 & more'));
  expect(m.searchParams.get('xt')).toBe(`urn:btih:${hash.toUpperCase()}`);
  expect(m.searchParams.get('dn')).toBe('Show S01E01 & more');
  expect(m.searchParams.getAll('tr').length).toBeGreaterThan(2);
});

test('a hash is not a name', () => {
  expect(magnetFromHash(hash, hash)).not.toContain('dn=');
  expect(magnetFromHash(hash)).not.toContain('dn=');
});
