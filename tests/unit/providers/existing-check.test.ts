import { afterEach, describe, expect, test } from 'bun:test';
import { registry } from '../../../src/providers';

const saved = registry.enabled;
afterEach(() => { (registry as any).enabled = saved; });
const fake = (id: string, impl: Record<string, any>) =>
  ({ id, isRateLimited: () => false, checkExisting: async () => false, ...impl }) as any;

describe('checking whether a title is already on a provider', () => {
  test('found on any provider', async () => {
    (registry as any).enabled = () => [fake('a', {}), fake('b', { checkExisting: async () => true })];
    expect(await registry.checkExistingAcrossAll('x')).toEqual({ exists: true, provider: 'b' });
  });

  test('a rate-limited or failing provider makes the answer unknown, not missing', async () => {
    (registry as any).enabled = () => [fake('a', { isRateLimited: () => true }), fake('b', {})];
    expect(await registry.checkExistingAcrossAll('x')).toEqual({ exists: false, unknown: true });
    (registry as any).enabled = () => [fake('a', { checkExisting: async () => { throw new Error('429'); } })];
    expect(await registry.checkExistingAcrossAll('x')).toEqual({ exists: false, unknown: true });
  });

  test('genuinely missing only when every provider answered', async () => {
    (registry as any).enabled = () => [fake('a', {}), fake('b', {})];
    expect(await registry.checkExistingAcrossAll('x')).toEqual({ exists: false });
  });
});
