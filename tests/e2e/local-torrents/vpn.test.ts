/**
 * E2E tests that torrents only ever go through the VPN or proxy.
 *
 * Two made-up networks joined by one cable: "home", with a DNS server that belongs to the internet
 * provider, and "world", with a VPN server and, behind it, a tracker, a seeder and the VPN's DNS.
 * Everything home sends crosses the cable, where all of it is recorded. Whatever isn't for the VPN
 * server is a leak.
 *
 * Needs root, and WireGuard, OpenVPN and tcpdump; skipped without them.
 */

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENGINE, makeTorrent, until } from './swarm';

setDefaultTimeout(120_000);

const has = (c: string) => spawnSync('which', [c]).status === 0;
const able = !!ENGINE && process.getuid?.() === 0 && ['ip', 'wg', 'openvpn', 'openssl', 'tcpdump', 'python3', 'curl'].every(has) && fs.existsSync('/dev/net/tun');
const LAB = path.join(__dirname, 'vpn-lab.py');

describe.skipIf(!able)('torrents through a VPN or proxy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-vpn-'));
  const id = process.pid % 10_000;
  const [HOME, WORLD] = [`sdhome${id}`, `sdworld${id}`];
  const lab = path.join(root, 'lab.log');
  const running: ChildProcess[] = [];
  let clients: Client[] = [];

  const sh = (cmd: string, input?: string) => {
    const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', input });
    if (r.status !== 0) throw new Error(`${cmd.slice(0, 200)}: ${r.status} ${r.stderr}`);
    return r.stdout.trim();
  };
  const home = (cmd: string) => sh(`ip netns exec ${HOME} ${cmd}`);
  const world = (cmd: string) => sh(`ip netns exec ${WORLD} ${cmd}`);
  const start = (ns: string, cmd: string, args: string[], env = {}) => {
    const p = spawn('ip', ['netns', 'exec', ns, cmd, ...args], { stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, ...env } });
    running.push(p);
    return p;
  };
  const labLines = () => (fs.existsSync(lab) ? fs.readFileSync(lab, 'utf8').split('\n').filter(Boolean) : []);
  const provider = path.join(root, 'provider.log');
  /** Names the internet provider's DNS was asked for. */
  const providerSaw = () => (fs.existsSync(provider) ? fs.readFileSync(provider, 'utf8').split('\n').filter((l) => l.startsWith('dns ')).map((l) => l.split(' ')[1]) : []);

  /** Records the cable, and says what crossed it that wasn't `ok`. */
  async function recording(ok: string) {
    const file = path.join(root, `cable-${randomBytes(3).toString('hex')}.pcap`);
    // Address discovery between the two ends isn't traffic of ours
    const p = start(HOME, 'tcpdump', ['-Z', 'root', '--immediate-mode', '-i', 'cable', '-U', '-w', file, 'ip or ip6 and not icmp6']);
    await until(() => fs.existsSync(file) && fs.statSync(file).size > 0);
    return async () => {
      await new Promise((r) => setTimeout(r, 400));
      p.kill('SIGTERM');
      await until(() => p.exitCode !== null || p.signalCode !== null);
      const read = (filter: string) => sh(`tcpdump -Z root -nn -r ${file} '${filter}'`).split('\n').filter(Boolean);
      return { total: read('ip').length, leaks: read(`not (${ok}) and not icmp6 and not src host 10.200.0.2 and not (${GONE})`) };
    };
  }

  class Client {
    readonly dir = fs.mkdtempSync(path.join(root, 'client-'));
    readonly proc: ChildProcess;
    log = '';
    constructor(tunnel?: object, env: Record<string, string> = {}) {
      this.proc = spawn('ip', ['netns', 'exec', HOME, ENGINE!], {
        env: {
          PATH: process.env.PATH, TORRENTS_DIR: this.dir, TORRENTS_STATE_DIR: path.join(this.dir, 'state'), TORRENTS_API_PORT: '18700', TORRENTS_API_TOKEN: 'test',
          TORRENTS_PEER_PORT: '18701', TORRENTS_MIN_FREE_GB: '0', ...(tunnel ? { TORRENTS_TUNNEL: 'true' } : {}), ...env,
        },
      });
      this.proc.stdin!.end(tunnel ? JSON.stringify(tunnel) : '');
      for (const s of [this.proc.stdout!, this.proc.stderr!]) s.on('data', (d) => { this.log += d; });
      clients.push(this);
    }
    get ended() { return this.proc.exitCode !== null || this.proc.signalCode !== null; }
    call(method: string, route: string, body?: unknown): any {
      const out = spawnSync('ip', ['netns', 'exec', HOME, 'curl', '-s', '-m', '50', '-X', method, '-H', 'Authorization: Bearer test', '-H', 'Content-Type: application/json', ...(body ? ['--data-binary', '@-'] : []), `http://127.0.0.1:18700${route}`], { encoding: 'utf8', input: body ? JSON.stringify(body) : undefined, maxBuffer: 1e8 }).stdout;
      return out ? JSON.parse(out) : null;
    }
    ready = async () => {
      // The calls below hold everything else up, so let the settings go out first
      await new Promise((r) => setTimeout(r, 300));
      return until(() => { if (this.ended) throw new Error(this.log); return this.call('GET', '/status'); }, 60_000, () => this.log);
    };
    async stop() {
      if (!this.ended) this.proc.kill('SIGTERM');
      await until(() => this.ended);
    }
  }

  /** Something only the seeder in the world has. */
  async function seeded(name: string, announce = 'http://tracker.world.test:7000/announce') {
    const data = randomBytes(6_000_000);
    const t = makeTorrent(name, { 'film.mkv': data }, announce);
    const dir = path.join(root, 'seeder', 'data', t.hash);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'film.mkv'), data);
    const own = makeTorrent(name, { 'film.mkv': data }, 'http://10.77.0.1:7000/announce');
    world(`curl -s -X POST -H 'Authorization: Bearer test' -H 'Content-Type: application/json' -d '${JSON.stringify({ torrent: own.file.toString('base64') })}' http://127.0.0.1:18710/torrents`);
    await until(() => JSON.parse(world(`curl -s -H 'Authorization: Bearer test' http://127.0.0.1:18710/torrents`)).find((x: any) => x.hash === t.hash)?.state === 'seeding');
    await until(() => labLines().some((l) => l.startsWith('announce')));
    return { ...t, data };
  }
  const downloaded = (c: Client, t: { hash: string; data: Buffer }) => until(() => c.call('GET', '/torrents')?.find((x: any) => x.hash === t.hash)?.finished, 40_000, () => c.log + labLines().join('\n'))
    .then(() => expect(fs.readFileSync(path.join(c.dir, 'data', t.hash, 'film.mkv')).equals(t.data)).toBe(true));

  const keys = () => { const k = sh('wg genkey'); return { k, pub: sh('wg pubkey', k) }; };
  let server: ReturnType<typeof keys>;
  let client: ReturnType<typeof keys>;
  const wgFile = (o: { key?: string; endpoint?: string } = {}) => `[Interface]
PrivateKey = ${o.key ?? client.k}
Address = 10.77.0.2/32, fd77::2/128
DNS = 10.77.0.1
PostUp = touch ${root}/ran

[Peer]
PublicKey = ${server.pub}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = ${o.endpoint ?? 'vpn.provider.test:51820'}
`;
  const VPN = 'udp and host 10.200.0.2 and port 51820';
  /** The kernel telling the VPN server that nobody is listening any more. */
  const GONE = 'icmp[icmptype] = icmp-unreach and dst host 10.200.0.2';
  const LOOKUP = 'udp and host 10.200.0.2 and port 53';

  beforeAll(async () => {
    for (const ns of [HOME, WORLD]) sh(`ip netns add ${ns}; ip -n ${ns} link set lo up`);
    sh(`ip -n ${HOME} link add cable type veth peer name cable netns ${WORLD}`);
    // Everything not at home goes down the cable, so any leak is on it
    sh(`ip -n ${HOME} addr add 10.200.0.1/24 dev cable; ip -n ${HOME} link set cable up; ip -n ${HOME} route add default via 10.200.0.2`);
    sh(`ip -n ${WORLD} addr add 10.200.0.2/24 dev cable; ip -n ${WORLD} link set cable up`);
    fs.mkdirSync(`/etc/netns/${HOME}`, { recursive: true });
    fs.writeFileSync(`/etc/netns/${HOME}/resolv.conf`, 'nameserver 10.200.0.2\noptions timeout:1 attempts:1\n');

    server = keys();
    client = keys();
    start(WORLD, 'wireguard-go', ['-f', 'wg0'], { LOG_LEVEL: 'error' });
    if (!has('wireguard-go')) world('ip link add wg0 type wireguard');
    await until(() => { try { return world('ip link show wg0'); } catch { return null; } });
    // Not from a file: newer Ubuntus only let wg read the ones in /etc/wireguard
    sh(`ip netns exec ${WORLD} wg setconf wg0 /dev/stdin`, `[Interface]\nPrivateKey = ${server.k}\nListenPort = 51820\n[Peer]\nPublicKey = ${client.pub}\nAllowedIPs = 10.77.0.2/32, fd77::2/128\n`);
    world('ip addr add 10.77.0.1/24 dev wg0');
    world('ip link set wg0 up');

    const names = ['tracker.world.test=10.77.0.1', 'vpn.provider.test=10.200.0.2'];
    start(WORLD, 'python3', [LAB, provider, 'dns', '10.200.0.2', ...names]);
    start(WORLD, 'python3', [LAB, lab, 'dns', '10.77.0.1', ...names]);
    start(WORLD, 'python3', [LAB, lab, 'tracker', '10.77.0.1', '7000']);
    start(WORLD, 'python3', [LAB, lab, 'socks', '10.200.0.2', '1080', 'me', 'p@ss', ...names]);
    start(WORLD, ENGINE!, [], {
      TORRENTS_DIR: path.join(root, 'seeder'), TORRENTS_STATE_DIR: path.join(root, 'seeder', 'state'), TORRENTS_API_PORT: '18710', TORRENTS_API_TOKEN: 'test', TORRENTS_PEER_PORT: '18711', TORRENTS_DHT: 'false', TORRENTS_MIN_FREE_GB: '0',
    });
    await until(() => labLines().filter((l) => l.startsWith('ready')).length === 3 && fs.existsSync(provider));
    await until(() => { try { return world(`curl -s -H 'Authorization: Bearer test' http://127.0.0.1:18710/status`); } catch { return null; } });
  });
  afterEach(async () => {
    await Promise.all(clients.map((c) => c.stop()));
    clients = [];
    fs.rmSync(lab, { force: true });
    fs.rmSync(provider, { force: true });
  });
  afterAll(() => {
    for (const p of running) p.kill('SIGKILL');
    for (const ns of [HOME, WORLD]) {
      spawnSync('sh', ['-c', `ip netns pids ${ns} | xargs -r kill -9; ip netns del ${ns}`]);
    }
    fs.rmSync(`/etc/netns/${HOME}`, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('the recording does catch a client without a VPN', async () => {
    const stop = await recording(VPN);
    const c = new Client();
    await c.ready();
    c.call('POST', '/torrents', { torrent: makeTorrent('Bare', { 'a': randomBytes(10) }, 'http://tracker.world.test:7000/announce').file.toString('base64') });
    await until(() => providerSaw().includes('tracker.world.test'));
    expect((await stop()).leaks.length).toBeGreaterThan(0);
  });

  test('WireGuard: downloads, and nothing but the VPN is on the cable', async () => {
    const t = await seeded('Through.WireGuard');
    const [routes, resolv] = [home('ip route'), home('cat /etc/resolv.conf')];
    // The one lookup outside is the VPN server's own name, before there is a tunnel
    const stop = await recording(`(${VPN}) or (${LOOKUP})`);
    const c = new Client({ config: wgFile() }, { TORRENTS_CHECK_URL: 'http://tracker.world.test:7000/ip' });
    const s = await c.ready();
    expect(s.tunnel).toEqual({ kind: 'wireguard', server: 'vpn.provider.test:51820', dns: ['10.77.0.1'], ipv6: expect.any(Boolean), connected: true });
    c.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    // Names no one should hear about, and a DHT and UDP trackers that try the whole internet
    c.call('POST', '/torrents', { magnet: `magnet:?xt=urn:btih:${'c'.repeat(40)}&tr=udp%3A%2F%2Fsecret.name.test%3A80&tr=http%3A%2F%2Fother.name.test%2Fannounce` });
    await downloaded(c, t);
    await until(() => labLines().some((l) => l === 'dns secret.name.test 10.77.0.2') && labLines().some((l) => l === 'dns other.name.test 10.77.0.2'));
    const { total, leaks } = await stop();
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(total).toBeGreaterThan(1000);
    expect([...new Set(providerSaw())]).toEqual(['vpn.provider.test']);
    // What the leak check shows: the VPN's address, and lookups that come from it
    expect(c.call('POST', '/tunnel/check')).toEqual({ address: '10.77.0.2', dns_seen_as: ['10.77.0.2'] });
    // The tracker saw the VPN's address
    expect(labLines().filter((l) => l.startsWith('announce') && l.includes(' 18701')).every((l) => l.startsWith('announce 10.77.0.2 '))).toBe(true);
    // The rest of the machine is as it was, and nothing in the file was run
    expect([home('ip route'), home('cat /etc/resolv.conf')]).toEqual([routes, resolv]);
    expect(home('ip -o link')).not.toContain('wg-');
    expect(fs.existsSync(`${root}/ran`)).toBe(false);
  });

  test('every thread of the client is sealed in, except the one that carries the tunnel', async () => {
    const c = new Client({ config: wgFile() });
    await c.ready();
    const pid = sh(`ip netns pids ${HOME} | while read p; do [ "$(readlink /proc/$p/exe)" = "${fs.realpathSync(ENGINE!)}" ] && echo $p; done; true`).split('\n')[0]
      || String(c.proc.pid);
    const outside = fs.readdirSync(`/proc/${pid}/task`).filter((t) => fs.readlinkSync(`/proc/${pid}/task/${t}/ns/net`) === home('readlink /proc/self/ns/net'));
    expect(outside.map((t) => fs.readFileSync(`/proc/${pid}/task/${t}/comm`, 'utf8').trim())).toEqual(expect.arrayContaining(['outside']));
    expect(outside.every((t) => fs.readFileSync(`/proc/${pid}/task/${t}/comm`, 'utf8').trim() === 'outside')).toBe(true);
  });

  test('when the VPN dies, everything stops and nothing goes around it', async () => {
    const t = await seeded('After.The.End');
    const c = new Client({ config: wgFile() }, { TORRENTS_TUNNEL_SILENCE: '15' });
    await c.ready();
    // The server forgets us, as when a subscription ends or it goes away
    world(`wg set wg0 peer ${client.pub} remove`);
    fs.rmSync(provider, { force: true });
    try {
      const stop = await recording(VPN);
      c.call('POST', '/torrents', { torrent: t.file.toString('base64') });
      await until(() => c.ended, 90_000, () => c.log);
      const { leaks } = await stop();
      expect(leaks.slice(0, 5)).toEqual([]);
      expect(providerSaw()).toEqual([]);
      expect(c.log).toContain('stopped answering');
      // And it doesn't start without one
      const again = new Client({ config: wgFile() });
      await until(() => again.ended, 60_000, () => `still running: ${again.log}`);
      expect(again.log).toContain('didn\'t answer');
      expect(again.log).not.toContain('ready on');
    } finally {
      world(`wg set wg0 peer ${client.pub} allowed-ips 10.77.0.2/32,fd77::2/128`);
    }
  });

  test('a file that is wrong never starts the client', async () => {
    for (const [tunnel, why] of [
      [{ config: wgFile({ key: keys().k }) }, 'didn\'t answer'],
      [{ config: wgFile().replace(/DNS.*/, '') }, 'no DNS line'],
      [{ config: wgFile({ endpoint: 'gone.provider.test:51820' }) }, 'can\'t find the VPN server'],
      [{}, 'no VPN file or proxy'],
      [{ proxy: 'socks5://10.200.0.2:9' }, 'can\'t reach the proxy'],
      [{ proxy: 'socks5://me:wrong@10.200.0.2:1080' }, 'refused the username or password'],
      [{ proxy: 'socks5://10.200.0.2:1080' }, 'needs a username'],
    ] as const) {
      const c = new Client(tunnel);
      await until(() => c.ended, 60_000);
      expect(c.log).toContain(why);
      expect(c.log).not.toContain('ready on');
    }
  });

  describe('OpenVPN', () => {
    const dir = path.join(root, 'ovpn');
    const PORT = 'udp and host 10.200.0.2 and port 1194';
    let file = '';
    beforeAll(async () => {
      fs.mkdirSync(dir);
      const ssl = (c: string) => sh(`cd ${dir} && openssl ${c} 2>/dev/null`);
      ssl('req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -keyout ca.key -out ca.crt -subj /CN=ca');
      ssl('req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout s.key -out s.csr -subj /CN=server');
      ssl('x509 -req -in s.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -out s.crt');
      fs.writeFileSync(`${dir}/login.sh`, '#!/bin/sh\n[ "$username" = me ] && [ "$password" = "pa ss" ]\n', { mode: 0o755 });
      fs.writeFileSync(`${dir}/server.conf`, `dev tun7\nproto udp\nport 1194\nlocal 10.200.0.2\nserver 10.78.0.0 255.255.255.0\ntopology subnet\nca ${dir}/ca.crt\ncert ${dir}/s.crt\nkey ${dir}/s.key\ndh none\n`
        + `verify-client-cert none\nusername-as-common-name\nscript-security 3\nauth-user-pass-verify ${dir}/login.sh via-env\nkeepalive 2 8\npush "redirect-gateway def1"\npush "dhcp-option DNS 10.77.0.1"\npush "route 10.77.0.0 255.255.255.0"\n`);
      start(WORLD, 'openvpn', ['--config', `${dir}/server.conf`]);
      await until(() => { try { return world('ip link show tun7'); } catch { return null; } });
      file = `client\ndev tun\nproto udp\nremote vpn.provider.test 1194\nauth-user-pass\nup "/usr/bin/touch ${root}/ran"\nredirect-gateway def1\nnobind\n<ca>\n${fs.readFileSync(`${dir}/ca.crt`, 'utf8')}</ca>\n`;
    });

    test('downloads, and nothing but the VPN is on the cable', async () => {
      const t = await seeded('Through.OpenVPN');
      const [routes, resolv] = [home('ip route'), home('cat /etc/resolv.conf')];
      const stop = await recording(`(${PORT}) or (${LOOKUP})`);
      const c = new Client({ config: file, username: 'me', password: 'pa ss' });
      expect((await c.ready()).tunnel).toMatchObject({ kind: 'openvpn', dns: ['10.77.0.1'], connected: true });
      c.call('POST', '/torrents', { torrent: t.file.toString('base64') });
      c.call('POST', '/torrents', { magnet: `magnet:?xt=urn:btih:${'d'.repeat(40)}&tr=udp%3A%2F%2Fsecret.name.test%3A80` });
      await downloaded(c, t);
      await until(() => labLines().some((l) => l.startsWith('dns secret.name.test 10.78.')));
      const { total, leaks } = await stop();
      expect(leaks.slice(0, 5)).toEqual([]);
      expect(total).toBeGreaterThan(1000);
      expect([...new Set(providerSaw())]).toEqual(['vpn.provider.test']);
      expect([home('ip route'), home('cat /etc/resolv.conf')]).toEqual([routes, resolv]);
      expect(fs.existsSync(`${root}/ran`)).toBe(false);
      // No login left lying around, and no OpenVPN left running
      expect(fs.existsSync(path.join(c.dir, 'state', 'openvpn', 'login'))).toBe(false);
      await c.stop();
      await until(() => !home('ip -o link').includes('sdvpn'));
    });

    test('a wrong password is said plainly', async () => {
      const c = new Client({ config: file, username: 'me', password: 'no' });
      await until(() => c.ended, 90_000);
      expect(c.log).toContain('refused the username or password');
    });

    test('when it disconnects, torrents stop', async () => {
      const c = new Client({ config: file, username: 'me', password: 'pa ss' });
      await c.ready();
      const stop = await recording(PORT);
      sh(`ip netns pids ${HOME} | while read p; do grep -qa '^openvpn' /proc/$p/cmdline && kill -9 $p; done; true`);
      await until(() => c.ended, 20_000);
      expect(c.log).toContain('OpenVPN disconnected');
      expect((await stop()).leaks.slice(0, 5)).toEqual([]);
    });
  });

  test('SOCKS5: downloads, and nothing goes around the proxy', async () => {
    const t = await seeded('Through.A.Proxy');
    const stop = await recording('tcp and host 10.200.0.2 and port 1080');
    const c = new Client({ proxy: 'socks5://me:p%40ss@10.200.0.2:1080' }, { TORRENTS_CHECK_URL: 'http://tracker.world.test:7000/ip' });
    expect((await c.ready()).tunnel).toMatchObject({ kind: 'proxy', server: '10.200.0.2:1080', connected: true });
    c.call('POST', '/torrents', { torrent: t.file.toString('base64') });
    c.call('POST', '/torrents', { magnet: `magnet:?xt=urn:btih:${'e'.repeat(40)}&tr=udp%3A%2F%2Fsecret.name.test%3A80&tr=udp%3A%2F%2F10.200.0.2%3A9999` });
    await downloaded(c, t);
    // Names can't be looked up in there at all
    expect(c.call('POST', '/tunnel/check')).toEqual({ address: '10.77.0.1', dns_seen_as: [] });
    await new Promise((r) => setTimeout(r, 5_000));
    const { total, leaks } = await stop();
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(total).toBeGreaterThan(100);
    // Even names go to the proxy, not to any DNS server
    expect(providerSaw()).toEqual([]);
    expect(labLines()).toContain('socks 1 name tracker.world.test 7000');
  });
});
