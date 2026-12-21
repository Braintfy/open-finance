#!/usr/bin/python3 -ISB
# PURPOSE: Project only Restoremind stock from a fixed VPS loopback read. Never forward source credentials or orders.
import http.client
import json
import os
import re
import stat
import sys
import time
from pathlib import Path

if os.name == 'posix':
    import grp
    import pwd

ENV = Path('/etc/stores-inventory/service.env')
DEST = Path('/var/lib/of-stock-view/snapshot')
SITE = 'restoremind'
ID = re.compile(r'[a-zA-Z0-9_.:-]{1,160}')
LIMIT = 2 * 1024 * 1024


def check(condition):
    if not condition:
        raise ValueError('Invalid stock data')


def number(value, cap=1_000_000_000):
    check(type(value) is int and 0 <= value <= cap)
    return value


def identifier(value):
    check(isinstance(value, str) and ID.fullmatch(value))
    return value


def text(value):
    check(isinstance(value, str) and value.strip() and len(value) <= 240)
    check(not re.search(r'[\x00-\x1f\x7f]', value))
    return value


def project(data, now):
    check(data['version'] == 1 and data['providerWritesEnabled'] is False)
    stamp = number(data['generatedAt'], 4_102_444_800)
    check(now - 120 <= stamp <= now + 60)
    check(isinstance(data['pools'], list) and len(data['pools']) <= 10_000)
    used = set()
    products = set()
    output = []
    for pool in data['pools']:
        check(isinstance(pool['mappings'], list))
        links, shared = [], False
        for entry in pool['mappings']:
            if identifier(entry['store']) != SITE:
                shared = True
                continue
            product = identifier(entry['productId'])
            variant = entry['variantId']
            if variant is not None:
                variant = identifier(variant)
            key = (product, variant)
            check(key not in products and len(products) < 10_000)
            products.add(key)
            links.append({'productId': product, 'variantId': variant})
        if not links:
            continue
        key = identifier(pool['poolId'])
        check(key not in used and len(links) <= 512 and pool['scheme'] == 'fbs')
        used.add(key)
        source, status = pool['source'], pool['status']
        check(source in ('hub', 'ozon', 'mixed') and status in ('ready', 'unknown', 'stale', 'needs_baseline'))
        check(type(pool['ozonFresh']) is bool and type(pool['siteOnly']) is bool)
        check(not pool['siteOnly'] or source == 'hub')
        available = pool['websiteAvailable']
        check((available is not None) == (status == 'ready'))
        if available is not None:
            number(available)
        ozon = observed = None
        if pool['ozonFresh'] and not pool['siteOnly']:
            ozon = number(pool['ozonAvailable'])
            observed = number(pool['observedAt'], stamp + 60)
            check(0 < observed <= stamp and stamp - observed <= 900)
        check(status != 'ready' or source == 'hub' or ozon is not None)
        # This is already net of holds. Never reapply movements, returns, or plans here.
        output.append({
            'poolId': key, 'label': text(pool['label']), 'offerId': text(pool['offerId']),
            'warehouseId': identifier(pool['warehouseId']), 'siteOnly': pool['siteOnly'],
            'shared': shared, 'mappings': links, 'status': status, 'source': source,
            'websiteAvailable': available, 'ozonAvailable': ozon, 'observedAt': observed,
            'held': number(pool['held']), 'shortfall': number(pool['shortfall']),
            'pendingReturns': number(pool['pendingReturns']),
        })
    check(0 < len(output) <= 2500)
    doc = {'schema': 1, 'site': SITE, 'generatedAt': stamp, 'pools': output}
    content = (json.dumps(doc, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n').encode()
    check(len(content) <= LIMIT)
    return content


def read_hub_key():
    for parent in ENV.parents:
        st = parent.lstat()
        check(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022)
    found = []
    with os.fdopen(os.open(ENV, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding='utf-8') as stream:
        st = os.fstat(stream.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o077 and st.st_size < 262144)
        for line in stream:
            name, sep, value = line.strip().partition('=')
            if sep and name.strip() == 'INVENTORY_HUB_TOKEN':
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                    value = value[1:-1]
                found.append(value)
    check(len(found) == 1 and re.fullmatch(r'[\x21-\x7e]{16,1024}', found[0]))
    return found[0]


def verify_listener(conn):
    # Linux records both ends of this loopback connection. Authorize the established peer
    # before sending the bearer, even when the service is restarting. Never reconnect implicitly.
    sock = conn.sock
    check(sock.getpeername() == ('127.0.0.1', 3090))
    address, port = sock.getsockname()
    check(address == '127.0.0.1')
    service = pwd.getpwnam('stores-inventory').pw_uid
    check(service > 0)
    expected = ('0100007F:%04X' % 3090, '0100007F:%04X' % port, '01')
    with open('/proc/net/tcp', encoding='ascii') as entries:
        for line in entries:
            fields = line.split()
            if tuple(fields[1:4]) == expected:
                check(int(fields[7]) == service)
                return
    raise ValueError('Unverified listener')


def fetch(token):
    # A raw loopback client ignores proxy variables and never follows a redirect.
    conn = http.client.HTTPConnection('127.0.0.1', 3090, timeout=5)
    try:
        conn.auto_open = 0
        conn.connect()
        verify_listener(conn)
        conn.request('GET', '/v1/hub/topology', headers={'Authorization': 'Bearer ' + token})
        reply = conn.getresponse()
        check(reply.status == 200 and reply.getheader('Content-Type', '').split(';')[0] == 'application/json')
        buf = reply.read(8 * 1024 * 1024 + 1)
        check(len(buf) <= 8 * 1024 * 1024)
        return project(json.loads(buf.decode('utf-8')), int(time.time()))
    finally:
        conn.close()


def publish():
    # systemd provides a transient UID. Only the isolated child sees the loopback response.
    check(os.getuid() == 0 and len(sys.argv) == 1)
    worker = pwd.getpwnam('of-stock-export')
    viewers = grp.getgrnam('of-stock-view').gr_gid
    folder = DEST.lstat()
    check(stat.S_ISDIR(folder.st_mode) and folder.st_uid == 0 and folder.st_gid == viewers)
    check(stat.S_IMODE(folder.st_mode) == 0o750 and worker.pw_uid > 0 and worker.pw_gid > 0)
    temp = DEST / 'latest.part'
    os.umask(0o077)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        check(os.fstat(fd).st_nlink == 1 and stat.S_ISREG(os.fstat(fd).st_mode))
        os.fchmod(fd, 0o600)
        pid = os.fork()
        if not pid:
            try:
                token = read_hub_key()
                os.setgroups([])
                os.setresgid(worker.pw_gid, worker.pw_gid, worker.pw_gid)
                os.setresuid(worker.pw_uid, worker.pw_uid, worker.pw_uid)
                check(os.getresuid() == (worker.pw_uid,) * 3 and os.getresgid() == (worker.pw_gid,) * 3 and not os.getgroups())
                body = fetch(token)
                check(os.write(fd, body) == len(body))
            except Exception:
                os._exit(1)
            os._exit(0)
        check(os.waitpid(pid, 0)[1] == 0 and 0 < os.fstat(fd).st_size <= LIMIT)
        os.fchown(fd, 0, viewers)
        os.fchmod(fd, 0o640)
        os.fsync(fd)
        os.replace(temp, DEST / 'stock.json')
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        publish()
    except Exception:
        sys.exit('Stock projection failed. Previous snapshot preserved.')
