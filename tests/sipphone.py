#!/usr/bin/env python3
"""Telefone SIP mínimo (UDP) para testar contra um Asterisk de verdade: registra, atende sozinho, disca e troca
áudio (G.711). Faz o papel do telefone de mesa e, sem registrar (--no-register), o da operadora."""
import argparse
import hashlib
import os
import random
import re
import socket
import struct
import threading
import time

ap = argparse.ArgumentParser()
ap.add_argument('--server', required=True)
ap.add_argument('--bind', required=True)
ap.add_argument('--user', required=True)
ap.add_argument('--password', required=True)
ap.add_argument('--no-register', action='store_true')
ap.add_argument('--dial', default='')
ap.add_argument('--pcmu', action='store_true')
ap.add_argument('--reject', default='')  # operadora com defeito: responde todo INVITE com isto (ex.: "503 Service Unavailable")
ap.add_argument('--talk', type=float, default=5)
ap.add_argument('--life', type=float, default=90)
ap.add_argument('--expires', type=int, default=120)  # validade do registro: este telefone não renova
a = ap.parse_args()

shost, sport = a.server.split(':')
server = (shost, int(sport))
bhost, bport = a.bind.split(':')
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.bind((bhost, int(bport)))
sock.settimeout(0.5)
rtp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
rtp.bind((bhost, 0))
rtp.settimeout(0.2)
RTPPORT = rtp.getsockname()[1]


def say(*x):
    print(*x, flush=True)


def token():
    return '%08x' % random.getrandbits(32)


def parse(data):
    head, _, body = data.partition('\r\n\r\n')
    lines = head.split('\r\n')
    headers = []
    for ln in lines[1:]:
        k, _, v = ln.partition(':')
        headers.append((k.strip().lower(), v.strip()))
    return lines[0], headers, body


def get(h, name):
    return next((v for k, v in h if k == name), '')


def md5(s):
    return hashlib.md5(s.encode()).hexdigest()


def authorize(challenge, method, uri):
    p = dict((k.lower(), v.strip('"')) for k, v in re.findall(r'(\w+)=("[^"]*"|[^,\s]+)', challenge))
    ha1 = md5('%s:%s:%s' % (a.user, p['realm'], a.password))
    ha2 = md5('%s:%s' % (method, uri))
    out = 'Digest username="%s", realm="%s", nonce="%s", uri="%s", algorithm=MD5' % (a.user, p['realm'], p['nonce'], uri)
    if 'auth' in p.get('qop', ''):
        cnonce = token()
        resp = md5('%s:%s:00000001:%s:auth:%s' % (ha1, p['nonce'], cnonce, ha2))
        out += ', qop=auth, nc=00000001, cnonce="%s"' % cnonce
    else:
        resp = md5('%s:%s:%s' % (ha1, p['nonce'], ha2))
    out += ', response="%s"' % resp
    if 'opaque' in p:
        out += ', opaque="%s"' % p['opaque']
    return out


def send(lines, body='', to=server):
    msg = '\r\n'.join(lines + (['Content-Type: application/sdp'] if body else []) + ['Content-Length: %d' % len(body), '', '']) + body
    sock.sendto(msg.encode(), to)


def request(method, uri, frm, to, callid, cseq, branch=None, extra=(), body=''):
    send(['%s %s SIP/2.0' % (method, uri), 'Via: SIP/2.0/UDP %s:%s;branch=%s;rport' % (bhost, bport, branch or 'z9hG4bK' + token()),
          'Max-Forwards: 70', 'From: %s' % frm, 'To: %s' % to, 'Call-ID: %s' % callid, 'CSeq: %d %s' % (cseq, method),
          'Contact: <sip:%s@%s:%s>' % (a.user, bhost, bport), 'User-Agent: telefone-de-teste'] + list(extra), body)


def reply(h, status, tag=None, body=''):
    lines = ['SIP/2.0 %s' % status] + ['Via: %s' % v for k, v in h if k == 'via'] + ['Record-Route: %s' % v for k, v in h if k == 'record-route']
    to = get(h, 'to')
    if tag and 'tag=' not in to:
        to += ';tag=' + tag
    lines += ['From: %s' % get(h, 'from'), 'To: %s' % to, 'Call-ID: %s' % get(h, 'call-id'), 'CSeq: %s' % get(h, 'cseq'),
              'Contact: <sip:%s@%s:%s>' % (a.user, bhost, bport), 'Allow: INVITE, ACK, BYE, CANCEL, OPTIONS, NOTIFY']
    send(lines, body)


PT = 0 if a.pcmu else 8
SDP = ('v=0\r\no=- 1 1 IN IP4 %s\r\ns=-\r\nc=IN IP4 %s\r\nt=0 0\r\nm=audio %d RTP/AVP %d 101\r\n'
       'a=rtpmap:%d %s/8000\r\na=rtpmap:101 telephone-event/8000\r\na=ptime:20\r\na=sendrecv\r\n') % (bhost, bhost, RTPPORT, PT, PT, 'PCMU' if a.pcmu else 'PCMA')

# voz: quadros recebidos com fala (o tom que os telefones de teste mandam só usa dois valores de amostra).
media = {'on': False, 'peer': None, 'tx': 0, 'rx': 0, 'voz': 0}


def media_peer(body):
    ip = re.search(r'c=IN IP4 (\S+)', body)
    port = re.search(r'm=audio (\d+)', body)
    if ip and port:
        media['peer'] = (ip.group(1), int(port.group(1)))


def rtp_loop():
    seq, ts, ssrc = 0, 0, random.getrandbits(32)
    nxt = time.time()
    while True:
        if media['on'] and media['peer']:
            frame = bytes(0xD5 if (i // 4) % 2 else 0x55 for i in range(160))
            rtp.sendto(struct.pack('!BBHII', 0x80, PT, seq & 0xFFFF, ts & 0xFFFFFFFF, ssrc) + frame, media['peer'])
            media['tx'] += 1
            seq += 1
            ts += 160
        nxt += 0.02
        time.sleep(max(0, nxt - time.time()))


def rtp_read():
    while True:
        try:
            data, _ = rtp.recvfrom(2000)
            media['rx'] += 1
            if len(set(data[12:])) > 10:
                media['voz'] += 1
        except OSError:
            pass


threading.Thread(target=rtp_loop, daemon=True).start()
threading.Thread(target=rtp_read, daemon=True).start()

reg_uri = 'sip:%s:%s' % server
me = '<sip:%s@%s>' % (a.user, shost)
reg_from = me + ';tag=' + token()
reg_call = token() + '@' + bhost
reg_cseq = 1
if not a.no_register:
    request('REGISTER', reg_uri, reg_from, me, reg_call, reg_cseq, extra=['Expires: %d' % a.expires])

out = None  # ligação que este telefone fez


def dial_now():
    global out
    uri = 'sip:%s@%s:%s' % (a.dial, shost, sport)
    out = {'uri': uri, 'from': me + ';tag=' + token(), 'to': '<%s>' % uri, 'callid': token() + '@' + bhost, 'cseq': 0, 'tries': 0}
    place_call()
registered = False
start = time.time()
dialed_early = False


def place_call(auth=None):
    out['cseq'] += 1
    out['branch'] = 'z9hG4bK' + token()
    request('INVITE', out['uri'], out['from'], out['to'], out['callid'], out['cseq'], branch=out['branch'],
            extra=['Authorization: ' + auth] if auth else [], body=SDP)


while time.time() - start < a.life:
    if a.no_register and a.dial and not dialed_early:
        dialed_early = True
        dial_now()
    if out and out.get('hangup_at') and time.time() >= out['hangup_at']:
        out['hangup_at'] = 0
        request('BYE', out['target'], out['from'], out['to_tagged'], out['callid'], out['cseq'] + 1, extra=['Route: ' + r for r in out['routes']])
        media['on'] = False
        say('desliguei rx=%d tx=%d voz=%d' % (media['rx'], media['tx'], media['voz']))
    try:
        data, src = sock.recvfrom(65535)
    except socket.timeout:
        continue
    first, h, body = parse(data.decode(errors='replace'))
    if first.startswith('SIP/2.0'):
        code = int(first.split()[1])
        method = get(h, 'cseq').split()[-1]
        challenge = get(h, 'www-authenticate') or get(h, 'proxy-authenticate')
        if method == 'REGISTER':
            if code == 401 and reg_cseq < 3:
                reg_cseq += 1
                request('REGISTER', reg_uri, reg_from, me, reg_call, reg_cseq, extra=['Expires: %d' % a.expires, 'Authorization: ' + authorize(challenge, 'REGISTER', reg_uri)])
            elif code == 200 and not registered:
                registered = True
                say('registrado')
                if a.dial:
                    dial_now()
            elif code >= 300:
                say('registro recusado', code)
        elif method == 'INVITE' and out:
            if code == 401:
                request('ACK', out['uri'], out['from'], get(h, 'to'), out['callid'], out['cseq'], branch=out['branch'])
                out['tries'] += 1
                if out['tries'] < 2:
                    place_call(authorize(challenge, 'INVITE', out['uri']))
                else:
                    say('senha recusada ao discar')
            elif 200 <= code < 300:
                out['to_tagged'] = get(h, 'to')
                m = re.search(r'<([^>]+)>', get(h, 'contact'))
                out['target'] = m.group(1) if m else out['uri']
                out['routes'] = [v for k, v in h if k == 'record-route'][::-1]
                request('ACK', out['target'], out['from'], out['to_tagged'], out['callid'], out['cseq'])
                if not media['on']:
                    media_peer(body)
                    media['on'] = True
                    out['hangup_at'] = time.time() + a.talk
                    say('atenderam a minha ligação')
            elif code >= 300:
                request('ACK', out['uri'], out['from'], get(h, 'to'), out['callid'], out['cseq'], branch=out['branch'])
                say('ligação recusada', code)
        continue
    method = first.split()[0]
    if method == 'INVITE' and a.reject:
        say('recusando', a.reject)
        reply(h, a.reject, token())
    elif method == 'INVITE':
        media_peer(body)
        tag = token()
        if not media['on']:
            say('tocando', get(h, 'from'), 'pai=' + get(h, 'p-asserted-identity'))
            reply(h, '180 Ringing', tag)
            time.sleep(0.5)
            media['tag'] = tag
        reply(h, '200 OK', media.get('tag', tag), SDP)
        media['on'] = True
        say('atendi')
    elif method == 'BYE':
        reply(h, '200 OK')
        media['on'] = False
        say('fim rx=%d tx=%d voz=%d' % (media['rx'], media['tx'], media['voz']))
    elif method == 'CANCEL':
        reply(h, '200 OK')
    elif method != 'ACK':
        reply(h, '200 OK', token())
say('saindo rx=%d tx=%d' % (media['rx'], media['tx']))
