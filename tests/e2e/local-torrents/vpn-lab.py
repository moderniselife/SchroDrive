#!/usr/bin/env python3
"""The other end of the VPN tests: name servers, a tracker and a SOCKS5 proxy, each logging who asked.

  vpn-lab.py <log file> dns <address> <name=address>...
  vpn-lab.py <log file> tracker <address> <port>     (HTTP and UDP on the same port)
  vpn-lab.py <log file> socks <address> <port> <user> <password> <name=address>...
"""
import socket, struct, sys, threading, time

log_file, kind, address, *rest = sys.argv[1:]
lock = threading.Lock()


def log(*what):
    with lock, open(log_file, 'a') as f:
        print(*what, file=f, flush=True)


def names(pairs):
    return dict(p.split('=') for p in pairs)


def dns():
    known = names(rest)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind((address, 53))
    while True:
        q, who = s.recvfrom(2048)
        at, parts = 12, []
        while q[at]:
            parts.append(q[at + 1:at + 1 + q[at]].decode())
            at += q[at] + 1
        name, kind_ = '.'.join(parts), struct.unpack('>H', q[at + 1:at + 3])[0]
        log('dns', name, who[0])
        # whoami names answer with the asker, as Akamai's does
        ip = who[0] if name.startswith('whoami.') else known.get(name)
        found = ip is not None and kind_ == 1
        head = q[:2] + struct.pack('>HHHHH', 0x8180 if ip else 0x8183, 1, 1 if found else 0, 0, 0)
        answer = b'\xc0\x0c' + struct.pack('>HHIH', 1, 1, 5, 4) + socket.inet_aton(ip) if found else b''
        s.sendto(head + q[12:at + 5] + answer, who)


peers = {}


def announce(info_hash, who, port):
    log('announce', who, port)
    swarm = peers.setdefault(info_hash, set())
    others = b''.join(socket.inet_aton(i) + struct.pack('>H', p) for i, p in swarm if (i, p) != (who, port))
    swarm.add((who, port))
    return others


def http_tracker():
    from urllib.parse import unquote_to_bytes
    s = socket.create_server((address, int(rest[0])))

    def one(c, who):
        try:
            line = c.recv(4096).split(b'\r\n')[0].split()[1]
            if line == b'/ip':
                return c.sendall(b'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: %d\r\n\r\n' % len(who) + who.encode())
            q = dict(p.split(b'=', 1) for p in line.split(b'?', 1)[1].split(b'&') if b'=' in p)
            found = announce(unquote_to_bytes(q[b'info_hash']), who, int(q[b'port']))
            body = b'd8:intervali1800e5:peers%d:' % len(found) + found + b'e'
            c.sendall(b'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: %d\r\n\r\n' % len(body) + body)
        except Exception as e:
            log('tracker-error', repr(e))
        finally:
            c.close()
    while True:
        c, a = s.accept()
        threading.Thread(target=one, args=(c, a[0]), daemon=True).start()


def udp_tracker():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind((address, int(rest[0])))
    while True:
        d, who = s.recvfrom(2048)
        log('udp', who[0], len(d))


def pump(a, b):
    try:
        while (d := a.recv(65536)):
            b.sendall(d)
    except OSError:
        pass
    for s in (a, b):
        try:
            s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def socks():
    known = names(rest[3:])
    s = socket.create_server((address, int(rest[0])))

    def one(c, who):
        def need(n):
            b = b''
            while len(b) < n:
                m = c.recv(n - len(b))
                if not m:
                    raise EOFError
                b += m
            return b
        try:
            _, n = need(2)
            if 2 not in need(n):
                c.sendall(b'\x05\xff')
                raise ValueError('no login offered')
            c.sendall(b'\x05\x02')
            need(1)
            user = need(need(1)[0]).decode()
            password = need(need(1)[0]).decode()
            ok = (user, password) == (rest[1], rest[2])
            c.sendall(b'\x01' + (b'\x00' if ok else b'\x01'))
            assert ok
            _, cmd, _, t = need(4)
            host = socket.inet_ntoa(need(4)) if t == 1 else need(need(1)[0]).decode()
            port = struct.unpack('>H', need(2))[0]
            log('socks', cmd, 'name' if t == 3 else 'ip', host, port)
            to = socket.create_connection((known.get(host, host), port), timeout=5)
            to.settimeout(None)
            c.sendall(b'\x05\x00\x00\x01' + bytes(6))
            threading.Thread(target=pump, args=(to, c), daemon=True).start()
            pump(c, to)
        except Exception as e:
            log('socks-error', repr(e))
            c.close()
    while True:
        c, a = s.accept()
        threading.Thread(target=one, args=(c, a[0]), daemon=True).start()


run = {'dns': [dns], 'tracker': [http_tracker, udp_tracker], 'socks': [socks]}[kind]
for f in run:
    threading.Thread(target=f, daemon=True).start()
log('ready', kind)
while True:
    time.sleep(60)
