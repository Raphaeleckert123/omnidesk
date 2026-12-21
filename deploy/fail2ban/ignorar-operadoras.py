#!/usr/bin/env python3
"""ignorecommand do fail2ban: sai com 0 (não banir) se o IP é de uma operadora cadastrada no OmniDesk.

Sem isto, quem forjasse o IP da operadora faria o servidor bloquear a própria operadora (o telefone para).
A lista é escrita pela API junto com a configuração do Asterisk.
Uso: ignorar-operadoras.py IP [arquivo-da-lista]
"""
import ipaddress
import sys

LIST = sys.argv[2] if len(sys.argv) > 2 else '/data/omnidesk/operadoras.txt'
try:
    ip = ipaddress.ip_address(sys.argv[1])
    with open(LIST, encoding='ascii') as f:
        for line in f:
            try:
                if line.strip() and ip in ipaddress.ip_network(line.strip(), strict=False):
                    sys.exit(0)
            except ValueError:
                pass
except (IndexError, ValueError, OSError):
    pass
sys.exit(1)
