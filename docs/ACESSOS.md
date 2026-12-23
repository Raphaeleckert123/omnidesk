# Mapa de acessos da API

Gerado por `node tools/mapa-rotas.mjs` (rode `npm run build` na API antes). O teste `tests/acessos.test.mjs` confere cada linha na prática: rotas públicas só as listadas, as demais exigem login, perfil e permissão.

```
GET    /api/ai/breaker                                         login
PUT    /api/ai/breaker                                         login perfil:admin
POST   /api/ai/breaker/reset                                   login perfil:admin,supervisor
POST   /api/ai/breaker/trip                                    login perfil:admin,supervisor
GET    /api/ai/providers                                       login perfil:admin
POST   /api/ai/rewrite                                         login
GET    /api/ai/status                                          login
POST   /api/ai/test                                            login perfil:admin
GET    /api/ai/transcription/providers                         login perfil:admin
GET    /api/audit-logs                                         login perm:audit.view
POST   /api/auth/2fa/disable                                   login
POST   /api/auth/2fa/enable                                    login
POST   /api/auth/2fa/setup                                     login
POST   /api/auth/2fa/verify                                    PÚBLICA
GET    /api/auth/config                                        PÚBLICA
POST   /api/auth/login                                         PÚBLICA
POST   /api/auth/logout                                        PÚBLICA
GET    /api/auth/me                                            login
POST   /api/auth/password                                      login
POST   /api/auth/refresh                                       PÚBLICA
POST   /api/auth/setup                                         PÚBLICA
POST   /api/auth/signup                                        PÚBLICA
GET    /api/automations                                        login perm:automation.manage
POST   /api/automations                                        login perm:automation.manage
DELETE /api/automations/:id                                    login perm:automation.manage
PATCH  /api/automations/:id                                    login perm:automation.manage
GET    /api/automations/runs                                   login perm:automation.manage
GET    /api/backups                                            login perfil:admin
POST   /api/backups                                            login perfil:admin
POST   /api/backups/:id/upload                                 login perfil:admin
GET    /api/backups/access                                     login perfil:admin
GET    /api/backups/settings                                   login perfil:admin
PUT    /api/backups/settings                                   login perfil:admin
POST   /api/backups/settings/keypair                           login perfil:admin
POST   /api/backups/settings/test                              login perfil:admin
GET    /api/campaigns                                          login perm:campaigns.manage
POST   /api/campaigns                                          login perm:campaigns.manage
DELETE /api/campaigns/:id                                      login perm:campaigns.manage
GET    /api/campaigns/:id                                      login perm:campaigns.manage
PATCH  /api/campaigns/:id                                      login perm:campaigns.manage
POST   /api/campaigns/:id/:action                              login perm:campaigns.manage
GET    /api/campaigns/:id/sends                                login perm:campaigns.manage
POST   /api/campaigns/preview                                  login perm:campaigns.manage
GET    /api/channels                                           login perfil:admin
POST   /api/channels                                           login perfil:admin
PATCH  /api/channels/:id                                       login perfil:admin
GET    /api/channels/:id/templates                             login perfil:admin,supervisor,agent
POST   /api/channels/:id/test                                  login perfil:admin
POST   /api/channels/:id/whatsapp/retry-setup                  login perfil:admin
GET    /api/channels/active                                    login perfil:admin,supervisor,agent
POST   /api/channels/whatsapp/embedded-signup                  login perfil:admin
GET    /api/channels/whatsapp/signup-config                    login perfil:admin
GET    /api/conversations                                      login
GET    /api/conversations/:id                                  login
POST   /api/conversations/:id/accept                           login
POST   /api/conversations/:id/ai/analyze                       login
POST   /api/conversations/:id/ai/review                        login perfil:admin,supervisor
POST   /api/conversations/:id/ai/suggest                       login
POST   /api/conversations/:id/attachments                      login
POST   /api/conversations/:id/close                            login
PATCH  /api/conversations/:id/contact                          login
POST   /api/conversations/:id/customer                         login
PUT    /api/conversations/:id/customer                         login
GET    /api/conversations/:id/events                           login
GET    /api/conversations/:id/history                          login
GET    /api/conversations/:id/history/:otherId/messages        login
GET    /api/conversations/:id/history/search                   login
POST   /api/conversations/:id/media/:mediaId/transcribe        login
GET    /api/conversations/:id/messages                         login
POST   /api/conversations/:id/messages                         login
PATCH  /api/conversations/:id/priority                         login
POST   /api/conversations/:id/reopen                           login
GET    /api/conversations/:id/review                           login
PUT    /api/conversations/:id/tags                             login
POST   /api/conversations/:id/template                         login
POST   /api/conversations/:id/transfer                         login
POST   /api/conversations/outbound                             login
GET    /api/customers                                          login
POST   /api/customers                                          login
DELETE /api/customers/:id                                      login perm:customers.delete
GET    /api/customers/:id                                      login
PATCH  /api/customers/:id                                      login
POST   /api/customers/:id/merge                                login perm:customers.merge
GET    /api/customers/:id/timeline                             login
GET    /api/customers/duplicates                               login perm:customers.merge
GET    /api/customers/export                                   login perm:customers.export
GET    /api/customers/fields                                   login
POST   /api/customers/fields                                   login perm:customers.fields
DELETE /api/customers/fields/:id                               login perm:customers.fields
POST   /api/customers/import                                   login perm:customers.import
GET    /api/dashboard                                          login perm:reports.view
GET    /api/dashboard/csat                                     login perm:reports.view
GET    /api/departments                                        login
POST   /api/departments                                        login perfil:admin
DELETE /api/departments/:id                                    login perfil:admin
PATCH  /api/departments/:id                                    login perfil:admin
GET    /api/engines                                            login perfil:admin
GET    /api/engines/access                                     login perfil:admin
GET    /api/flows                                              login perfil:admin
POST   /api/flows                                              login perfil:admin
DELETE /api/flows/:id                                          login perfil:admin
GET    /api/flows/:id                                          login perfil:admin
PATCH  /api/flows/:id                                          login perfil:admin
POST   /api/flows/:id/publish                                  login perfil:admin
GET    /api/health                                             PÚBLICA
GET    /api/incidents                                          login
PATCH  /api/incidents                                          login perfil:admin,supervisor
POST   /api/incidents                                          login perfil:admin,supervisor
PUT    /api/incidents/config                                   login perfil:admin
POST   /api/incidents/resolve                                  login perfil:admin,supervisor
GET    /api/integrations/api-keys                              login perfil:admin
POST   /api/integrations/api-keys                              login perfil:admin
DELETE /api/integrations/api-keys/:id                          login perfil:admin
GET    /api/integrations/meta                                  login perfil:admin
GET    /api/integrations/webhooks                              login perfil:admin
POST   /api/integrations/webhooks                              login perfil:admin
DELETE /api/integrations/webhooks/:id                          login perfil:admin
PATCH  /api/integrations/webhooks/:id                          login perfil:admin
GET    /api/integrations/webhooks/:id/deliveries               login perfil:admin
POST   /api/integrations/webhooks/:id/deliveries/:deliveryId/retry login perfil:admin
POST   /api/integrations/webhooks/:id/secret                   login perfil:admin
POST   /api/integrations/webhooks/:id/test                     login perfil:admin
GET    /api/knowledge                                          login perfil:admin,supervisor
POST   /api/knowledge                                          login perfil:admin,supervisor
DELETE /api/knowledge/:id                                      login perfil:admin,supervisor
PATCH  /api/knowledge/:id                                      login perfil:admin,supervisor
POST   /api/knowledge/search                                   login perfil:admin,supervisor
GET    /api/knowledge/unanswered                               login perfil:admin,supervisor
DELETE /api/knowledge/unanswered/:id                           login perfil:admin,supervisor
POST   /api/knowledge/unanswered/:id/answer                    login perfil:admin,supervisor
POST   /api/knowledge/unanswered/:id/ignore                    login perfil:admin,supervisor
POST   /api/knowledge/unanswered/:id/reopen                    login perfil:admin,supervisor
GET    /api/media/:id                                          PÚBLICA
GET    /api/platform/access                                    login perfil:admin
GET    /api/platform/tenants                                   login perfil:admin
POST   /api/platform/tenants                                   login perfil:admin
POST   /api/platform/tenants/:id/reactivate                    login perfil:admin
POST   /api/platform/tenants/:id/suspend                       login perfil:admin
POST   /api/privacy/anonymize                                  login perfil:admin
GET    /api/privacy/export                                     login perfil:admin
POST   /api/privacy/retention/run                              login perfil:admin
GET    /api/public/interfone/:key                              PÚBLICA
GET    /api/public/privacidade                                 PÚBLICA
GET    /api/public/webchat/:key/config                         PÚBLICA
POST   /api/public/webchat/:key/session                        PÚBLICA
GET    /api/public/webchat/messages                            PÚBLICA
POST   /api/public/webchat/messages                            PÚBLICA
GET    /api/quality/reviews                                    login
GET    /api/quality/summary                                    login perfil:admin,supervisor
GET    /api/quick-replies                                      login
POST   /api/quick-replies                                      login perfil:admin,supervisor
DELETE /api/quick-replies/:id                                  login perfil:admin,supervisor
PATCH  /api/quick-replies/:id                                  login perfil:admin,supervisor
GET    /api/reports/export                                     login perm:reports.export
GET    /api/reports/overview                                   login perm:reports.view
GET    /api/settings/ai                                        login perfil:admin
PUT    /api/settings/ai                                        login perfil:admin
GET    /api/settings/business-hours                            login
PUT    /api/settings/business-hours                            login perfil:admin
GET    /api/settings/csat                                      login perfil:admin,supervisor
PUT    /api/settings/csat                                      login perfil:admin
GET    /api/settings/flood                                     login perfil:admin,supervisor
PUT    /api/settings/flood                                     login perfil:admin
POST   /api/settings/flood/release                             login perfil:admin,supervisor
GET    /api/settings/inbound                                   login perfil:admin,supervisor
PUT    /api/settings/inbound                                   login perfil:admin
GET    /api/settings/privacy                                   login perfil:admin
PUT    /api/settings/privacy                                   login perfil:admin
GET    /api/settings/queue                                     login
PUT    /api/settings/queue                                     login perfil:admin
GET    /api/settings/transcription                             login perfil:admin
PUT    /api/settings/transcription                             login perfil:admin
GET    /api/suppliers                                          login
POST   /api/suppliers                                          login
DELETE /api/suppliers/:id                                      login perm:suppliers.delete
GET    /api/suppliers/:id                                      login
PATCH  /api/suppliers/:id                                      login
GET    /api/suppliers/categories                               login
GET    /api/tags                                               login
POST   /api/tags                                               login perm:tags.manage
DELETE /api/tags/:id                                           login perm:tags.manage
PATCH  /api/tags/:id                                           login perm:tags.manage
GET    /api/users                                              login
POST   /api/users                                              login perfil:admin
PATCH  /api/users/:id                                          login perfil:admin
POST   /api/users/:id/reset-2fa                                login perfil:admin
PATCH  /api/users/me/status                                    login
GET    /api/users/permissions                                  login perfil:admin
GET    /api/users/remote-access                                login perfil:admin
GET    /api/v1/agents                                          chave:conversations:read
GET    /api/v1/conversations                                   chave:conversations:read
GET    /api/v1/conversations/:id                               chave:conversations:read
POST   /api/v1/conversations/:id/close                         chave:conversations:write
GET    /api/v1/conversations/:id/messages                      chave:conversations:read
POST   /api/v1/conversations/:id/messages                      chave:conversations:write
POST   /api/v1/conversations/:id/transfer                      chave:conversations:write
GET    /api/v1/customers                                       chave:customers:read
POST   /api/v1/customers                                       chave:customers:write
GET    /api/v1/customers/:id                                   chave:customers:read
PATCH  /api/v1/customers/:id                                   chave:customers:write
GET    /api/v1/departments                                     chave:conversations:read
GET    /api/v1/openapi.json                                    PÚBLICA
PUT    /api/voice/agents/:userId/state                         login perfil:admin,supervisor
GET    /api/voice/board                                        login perfil:admin,supervisor,agent
GET    /api/voice/callbacks                                    login perfil:admin,supervisor
POST   /api/voice/callbacks/:id/cancel                         login perfil:admin,supervisor
GET    /api/voice/calls                                        login perfil:admin,supervisor,agent
POST   /api/voice/calls/:id/hangup                             login perfil:admin,supervisor,agent
POST   /api/voice/calls/:id/hold                               login perfil:admin,supervisor,agent
POST   /api/voice/calls/:id/monitor                            login perfil:admin,supervisor,agent perm:voice.monitor
POST   /api/voice/calls/:id/move                               login perfil:admin,supervisor,agent perm:voice.monitor
POST   /api/voice/calls/:id/transfer                           login perfil:admin,supervisor,agent
POST   /api/voice/calls/outbound                               login perfil:admin,supervisor,agent
DELETE /api/voice/channels/:id/prompts/:name                   login perfil:admin
GET    /api/voice/channels/:id/prompts/:name                   login perfil:admin
POST   /api/voice/channels/:id/prompts/:name                   login perfil:admin
GET    /api/voice/code-call                                    login perfil:admin,supervisor,agent perm:voice.code
POST   /api/voice/code-call                                    login perfil:admin,supervisor,agent perm:voice.code
DELETE /api/voice/code-call/:channelId                         login perfil:admin,supervisor,agent perm:voice.code
DELETE /api/voice/code-call/:id/audio                          login perfil:admin,supervisor,agent perm:voice.code
GET    /api/voice/code-call/:id/audio                          login perfil:admin,supervisor,agent perm:voice.code
PUT    /api/voice/departments/:id/skills                       login perfil:admin
DELETE /api/voice/device                                       login perfil:admin,supervisor,agent
GET    /api/voice/device                                       login perfil:admin,supervisor,agent
POST   /api/voice/device                                       login perfil:admin,supervisor,agent
PUT    /api/voice/device                                       login perfil:admin,supervisor,agent
PUT    /api/voice/devices/:userId                              login perfil:admin
GET    /api/voice/devices/moved                                login perfil:admin
GET    /api/voice/extensions                                   login perfil:admin,supervisor,agent
GET    /api/voice/internal-calls                               login perfil:admin,supervisor,agent
GET    /api/voice/lines/status                                 login perfil:admin
GET    /api/voice/me                                           login perfil:admin,supervisor,agent
PUT    /api/voice/me/state                                     login perfil:admin,supervisor,agent
DELETE /api/voice/monitor                                      login perfil:admin,supervisor,agent perm:voice.monitor
GET    /api/voice/numbers                                      login perfil:admin
PUT    /api/voice/numbers                                      login perfil:admin
GET    /api/voice/prompts                                      login perfil:admin
GET    /api/voice/queue-prompts                                login perfil:admin
GET    /api/voice/queues                                       login perfil:admin,supervisor,agent
POST   /api/voice/queues                                       login perfil:admin
DELETE /api/voice/queues/:id                                   login perfil:admin
PATCH  /api/voice/queues/:id                                   login perfil:admin
PUT    /api/voice/queues/:id/members                           login perfil:admin
DELETE /api/voice/queues/:id/prompts/:name                     login perfil:admin
GET    /api/voice/queues/:id/prompts/:name                     login perfil:admin
POST   /api/voice/queues/:id/prompts/:name                     login perfil:admin
GET    /api/voice/reports                                      login perfil:admin,supervisor
GET    /api/voice/reports.csv                                  login perfil:admin,supervisor perm:reports.export
GET    /api/voice/reports/schedule                             login perfil:admin
PUT    /api/voice/reports/schedule                             login perfil:admin
POST   /api/voice/reports/schedule/send                        login perfil:admin
GET    /api/voice/softphone                                    login perfil:admin,supervisor,agent
GET    /api/webhooks/instagram/:key                            PÚBLICA
POST   /api/webhooks/instagram/:key                            PÚBLICA
GET    /api/webhooks/messenger/:key                            PÚBLICA
POST   /api/webhooks/messenger/:key                            PÚBLICA
POST   /api/webhooks/telegram/:key                             PÚBLICA
GET    /api/webhooks/whatsapp/:key                             PÚBLICA
POST   /api/webhooks/whatsapp/:key                             PÚBLICA
GET    /api/webhooks/whatsapp/app                              PÚBLICA
POST   /api/webhooks/whatsapp/app                              PÚBLICA
POST   /api/whatsapp-calls/:id/accept                          login
POST   /api/whatsapp-calls/:id/reject                          login
POST   /api/whatsapp-calls/:id/terminate                       login
GET    /api/whatsapp-calls/active                              login
GET    /api/whatsapp-calls/channels/:channelId/calling         login perfil:admin
PUT    /api/whatsapp-calls/channels/:channelId/calling         login perfil:admin
GET    /api/whatsapp-calls/ice-servers                         login
```
