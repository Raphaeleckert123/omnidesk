"""Segurança do proxy SIP: Kamailio real (127.0.0.1) entre um Asterisk falso (.2), a operadora (.3) e um atacante (.4).

Rode por tests/kamailio.test.sh. Confere que um estranho não consegue usar o proxy para falar com a operadora
e que as ligações legítimas continuam passando.
"""
import socket, sys, time, itertools

KAM = ('127.0.0.1', 15060)
AST = ('127.0.0.2', 15080)
OPR = ('127.0.0.3', 15060)
EVIL = ('127.0.0.4', 15060)
seq = itertools.count(1)


def sock(addr):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(addr)
    s.settimeout(0.05)
    return s


ast, opr, evil = sock(AST), sock(OPR), sock(EVIL)


def hdrs(msg, name):
    return [l.split(':', 1)[1].strip() for l in msg.split('\r\n\r\n')[0].split('\r\n')[1:] if l.lower().startswith(name.lower() + ':')]


def reply(s, msg, src, code='200 OK', contact=None):
    lines = [f'SIP/2.0 {code}']
    for h in ('Via', 'Record-Route', 'From', 'Call-ID', 'CSeq'):
        lines += [f'{h}: {v}' for v in hdrs(msg, h)]
    to = hdrs(msg, 'To')[0]
    lines.append(f'To: {to}' if 'tag=' in to else f'To: {to};tag=uas')
    if contact:
        lines.append(f'Contact: <{contact}>')
    lines.append('Content-Length: 0')
    s.sendto(('\r\n'.join(lines) + '\r\n\r\n').encode(), src)


def pump(seconds=0.8):
    """Recebe o que chegar nos três; Asterisk e operadora respondem 200. Devolve {nome: [mensagens]}."""
    got = {'ast': [], 'opr': [], 'evil': []}
    end = time.time() + seconds
    while time.time() < end:
        for name, s, me in (('ast', ast, AST), ('opr', opr, OPR), ('evil', evil, EVIL)):
            try:
                data, src = s.recvfrom(65535)
            except socket.timeout:
                continue
            m = data.decode(errors='replace')
            if m.startswith('OPTIONS'):
                reply(s, m, src)
                continue
            got[name].append(m)
            if not m.startswith('SIP/2.0') and not m.startswith('ACK') and name != 'evil':
                reply(s, m, src, contact=f'sip:{name}@{me[0]}:{me[1]}')
    return got


def request(method, ruri, frm, to, callid, extra=(), cseq=1):
    lines = [f'{method} {ruri} SIP/2.0', f'Via: SIP/2.0/UDP {frm[0]}:{frm[1]};branch=z9hG4bK-{next(seq)}-{time.time_ns()};rport',
             'Max-Forwards: 70', f'From: <sip:caller@{frm[0]}>;tag=uac', f'To: {to}', f'Call-ID: {callid}',
             f'CSeq: {cseq} {method}', f'Contact: <sip:caller@{frm[0]}:{frm[1]}>', *extra, 'Content-Length: 0']
    return ('\r\n'.join(lines) + '\r\n\r\n').encode()


def first(msgs, method):
    return next((m for m in msgs if m.startswith(method + ' ')), None)


fails = 0


def check(cond, label):
    global fails
    print(('OK   ' if cond else 'FALHA') + ' ' + label)
    fails += 0 if cond else 1


ROUTE = f'Route: <sip:{KAM[0]}:{KAM[1]};lr>'
OUT = f'sip:0900123456@{OPR[0]}:{OPR[1]}'
pump(0.3)

# ---------------- Ataques: pedido "no meio de uma conversa" que não existe ----------------
for method in ('INVITE', 'BYE', 'UPDATE', 'INFO', 'MESSAGE', 'REFER'):
    evil.sendto(request(method, OUT, EVIL, f'<{OUT}>;tag=forjado', f'atk-{method}', [ROUTE]), KAM)
    g = pump(0.5)
    check(first(g['opr'], method) is None, f'{method} forjado de fora não chega à operadora')
evil.sendto(request('ACK', OUT, EVIL, f'<{OUT}>;tag=forjado', 'atk-ack', [ROUTE]), KAM)
check(first(pump(0.5)['opr'], 'ACK') is None, 'ACK forjado não chega à operadora')
# destino escondido no parâmetro "alias" do endereço (usado para NAT)
alias = f'sip:x@{AST[0]}:{AST[1]};alias={OPR[0]}~{OPR[1]}~1'
evil.sendto(request('INVITE', alias, EVIL, f'<{OUT}>;tag=forjado', 'atk-alias', [ROUTE]), KAM)
check(first(pump(0.5)['opr'], 'INVITE') is None, 'INVITE com destino escondido em "alias" não chega à operadora')
# roteamento estrito: o destino verdadeiro vai no Route
evil.sendto(request('INVITE', f'sip:{KAM[0]}:{KAM[1]};lr', EVIL, f'<{OUT}>;tag=forjado', 'atk-strict', [f'Route: <{OUT}>']), KAM)
check(first(pump(0.5)['opr'], 'INVITE') is None, 'INVITE com destino no Route (roteamento estrito) não chega à operadora')
# duas rotas: a primeira é o proxy, a segunda é o destino verdadeiro
evil.sendto(request('INVITE', f'sip:x@{AST[0]}:{AST[1]}', EVIL, f'<{OUT}>;tag=forjado', 'atk-2rotas', [ROUTE, f'Route: <sip:{OPR[0]}:{OPR[1]};lr>']), KAM)
g = pump(0.5)
check(first(g['opr'], 'INVITE') is None, 'INVITE com duas rotas não chega à operadora')
evil.sendto(request('BYE', f'sip:x@{AST[0]}:9999', EVIL, f'<{OUT}>;tag=forjado', 'atk-porta', [ROUTE]), KAM)
g = pump(0.5)
check(any(m.startswith('SIP/2.0 403') for m in g['evil']), 'outra porta do servidor do Asterisk é recusada')
evil.sendto(request('INVITE', OUT, EVIL, f'<{OUT}>', 'atk-novo', [ROUTE]), KAM)
g = pump(0.6)
check(first(g['opr'], 'INVITE') is None, 'INVITE novo de fora não sai para a operadora (vai para o Asterisk decidir)')

# ---------------- Ligação de entrada legítima ----------------
opr.sendto(request('INVITE', f'sip:1130000000@{KAM[0]}:{KAM[1]}', OPR, f'<sip:1130000000@{KAM[0]}>', 'in-1'), KAM)
g = pump()
inv = first(g['ast'], 'INVITE')
ok = next((m for m in g['opr'] if m.startswith('SIP/2.0 200')), None)
check(bool(inv and ok), 'entrada: a operadora chega ao Asterisk e recebe o atendimento')
check(bool(inv) and f'X-OmniDesk-Src: {OPR[0]}' in inv, 'entrada: o IP real da operadora vai no cabeçalho')
to = f'<sip:1130000000@{KAM[0]}>;tag=uas'
dialog = [f'Route: {r}' for r in (hdrs(ok, 'Record-Route') if ok else [])]
contact = f'sip:ast@{AST[0]}:{AST[1]}'
for i, method in enumerate(('ACK', 'INVITE', 'BYE'), start=1):
    opr.sendto(request(method, contact, OPR, to, 'in-1', dialog, i), KAM)
    check(first(pump(0.6)['ast'], method) is not None, f'entrada: {method} da operadora chega ao Asterisk')
# fim partindo do Asterisk
ast.sendto(request('BYE', f'sip:caller@{OPR[0]}:{OPR[1]}', AST, f'<sip:x@{OPR[0]}>;tag=uac', 'in-1b', dialog, 1), KAM)
check(first(pump(0.6)['opr'], 'BYE') is not None, 'entrada: BYE do Asterisk chega à operadora')

# ---------------- Ligação de saída legítima ----------------
ast.sendto(request('INVITE', f'sip:11999990000@{OPR[0]}:{OPR[1]}', AST, f'<sip:11999990000@{OPR[0]}>', 'out-1'), KAM)
g = pump()
inv = first(g['opr'], 'INVITE')
ok = next((m for m in g['ast'] if m.startswith('SIP/2.0 200')), None)
check(bool(inv and ok), 'saída: o Asterisk chega à operadora')
dialog = [f'Route: {r}' for r in (hdrs(ok, 'Record-Route') if ok else [])]
ast.sendto(request('ACK', f'sip:opr@{OPR[0]}:{OPR[1]}', AST, f'<sip:11999990000@{OPR[0]}>;tag=uas', 'out-1', dialog), KAM)
check(first(pump(0.6)['opr'], 'ACK') is not None, 'saída: ACK chega à operadora')
# a operadora encerra: o destino é o contato que o Asterisk anunciou
opr.sendto(request('BYE', f'sip:caller@{AST[0]}:{AST[1]}', OPR, '<sip:caller@x>;tag=uac', 'out-1', dialog, 2), KAM)
check(first(pump(0.6)['ast'], 'BYE') is not None, 'saída: BYE da operadora chega ao Asterisk')

# Asterisk atrás de NAT: anuncia um endereço que não está na lista; a operadora precisa conseguir responder a ele
NAT = ('127.0.0.5', 15080)
nat = sock(NAT)
ast.sendto(request('INVITE', f'sip:11988880000@{OPR[0]}:{OPR[1]}', AST, f'<sip:11988880000@{OPR[0]}>', 'out-nat').replace(
    f'Contact: <sip:caller@{AST[0]}:{AST[1]}>'.encode(), f'Contact: <sip:caller@{NAT[0]}:{NAT[1]}>'.encode()), KAM)
g = pump()
ok = next((m for m in g['ast'] if m.startswith('SIP/2.0 200')), None)
dialog = [f'Route: {r}' for r in (hdrs(ok, 'Record-Route') if ok else [])]
opr.sendto(request('BYE', f'sip:caller@{NAT[0]}:{NAT[1]}', OPR, '<sip:caller@x>;tag=uac', 'out-nat', dialog, 2), KAM)
pump(0.6)
try:
    got_nat = nat.recvfrom(65535)[0].startswith(b'BYE')
except socket.timeout:
    got_nat = False
check(got_nat, 'NAT: o BYE da operadora chega ao endereço anunciado pelo Asterisk')

print(f'\n{fails} falha(s)')
sys.exit(1 if fails else 0)
