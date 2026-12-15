# Asterisk 22 (LTS) do PABX virtual do OmniDesk. Só cuida do áudio: SIP das operadoras, WebRTC dos
# ramais, gravação. URA, filas e distribuição ficam na API (ARI).
# Imagem base fixada pelo digest (andrius/asterisk:22 de 2026-12-03, Asterisk 22.11.0) para um build
# reproduzível. Para atualizar: docker pull andrius/asterisk:22 e troque o digest.
ARG ASTERISK_IMAGE=andrius/asterisk:22@sha256:591baf17c6c047574d39c6e21565eac959e2330a4e5f02ea5399ea829038cf03
FROM ${ASTERISK_IMAGE}
COPY conf/ /opt/omnidesk/conf/
COPY entrypoint.sh /opt/omnidesk/entrypoint.sh
RUN chmod 0755 /opt/omnidesk/entrypoint.sh \
 && mkdir -p /etc/asterisk/omnidesk /var/lib/asterisk/sounds/omnidesk/musica /var/spool/asterisk/recording \
 && chown -R asterisk /etc/asterisk/omnidesk /var/lib/asterisk/sounds/omnidesk /var/spool/asterisk
ENTRYPOINT ["/opt/omnidesk/entrypoint.sh"]
CMD ["/usr/sbin/asterisk", "-fn", "-U", "asterisk", "-p"]
