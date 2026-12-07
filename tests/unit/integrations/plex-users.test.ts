import { describe, expect, test } from 'bun:test';
import { parseSharedServers } from '../../../src/integrations/plexUsers';

describe('shared server list', () => {
  test('gives each friend\'s access token', () => {
    const xml = `<MediaContainer><SharedServer id="1" username="wiillk3" email="w@x" userID="17766670" accessToken="abc123" name="Server"><Section/></SharedServer>
      <SharedServer id="2" username="" email="pending@x" userID="5" accessToken="" /></MediaContainer>`;
    expect(parseSharedServers(xml)).toEqual([{ name: 'wiillk3', token: 'abc123' }]);
  });
});
