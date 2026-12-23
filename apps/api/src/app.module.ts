import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { ClientThrottlerGuard } from './common/throttler.guard.js';
import { AiController } from './ai/ai.controller.js';
import { AiBreakerController } from './ai/ai-breaker.controller.js';
import { FloodGuardService } from './security/flood-guard.service.js';
import { IncidentService } from './security/incident.service.js';
import { IncidentController } from './security/incident.controller.js';
import { InboundGuardService } from './security/inbound-guard.service.js';
import { AiBreakerService } from './ai/ai-breaker.service.js';
import { AiToolsController } from './ai/ai-tools.controller.js';
import { TranscriptionService } from './ai/transcription.service.js';
import { AiService } from './ai/ai.service.js';
import { KnowledgeService } from './ai/knowledge.service.js';
import { UnansweredController } from './ai/unanswered.controller.js';
import { UnansweredService } from './ai/unanswered.service.js';
import { AuditController } from './audit/audit.controller.js';
import { AuditService } from './audit/audit.service.js';
import { BackupsController } from './backups/backups.controller.js';
import { BackupsService } from './backups/backups.service.js';
import { BackupCloudService } from './backups/backup-cloud.service.js';
import { ContinuousCopyService } from './backups/continuous-copy.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { LoginGuardService } from './auth/login-guard.service.js';
import { RedisService } from './common/redis.service.js';
import { AbuseGuardService } from './security/abuse-guard.service.js';
import { ChannelsController } from './channels/channels.controller.js';
import { JwtAuthGuard, RolesGuard, TokenVerifier } from './common/guards.js';
import { ChannelDispatcher } from './conversations/channel-dispatcher.service.js';
import { ConversationsController } from './conversations/conversations.controller.js';
import { HistoryService } from './conversations/history.service.js';
import { ConversationsService } from './conversations/conversations.service.js';
import { WhatsAppCallsController } from './whatsapp/whatsapp-calls.controller.js';
import { WhatsAppCallsService } from './whatsapp/whatsapp-calls.service.js';
import { SuppliersController } from './suppliers/suppliers.controller.js';
import { SuppliersService } from './suppliers/suppliers.service.js';
import { ReportsController } from './reports/reports.controller.js';
import { SlaService } from './conversations/sla.service.js';
import { MessagingService } from './conversations/messaging.service.js';
import { RoutingService } from './conversations/routing.service.js';
import { DashboardController } from './dashboard/dashboard.controller.js';
import { DatabaseModule } from './database.module.js';
import { DepartmentsController } from './departments/departments.controller.js';
import { EnginesController } from './engines/engines.controller.js';
import { HealthController } from './health.controller.js';
import { FlowEngine } from './flows/flow-engine.service.js';
import { FlowsController } from './flows/flows.controller.js';
import { MediaController } from './media/media.controller.js';
import { MediaService } from './media/media.service.js';
import { SettingsController } from './settings/settings.controller.js';
import { QuickRepliesController } from './quick-replies/quick-replies.controller.js';
import { AgentsGateway } from './realtime/agents.gateway.js';
import { RealtimeService } from './realtime/realtime.service.js';
import { WebchatGateway } from './realtime/webchat.gateway.js';
import { UsersController } from './users/users.controller.js';
import { UsersService } from './users/users.service.js';
import { VisitorTokenService } from './webchat/visitor-token.service.js';
import { VisitorGuard, WebchatController } from './webchat/webchat.controller.js';
import { EmbeddedSignupService } from './whatsapp/embedded-signup.service.js';
import { WhatsAppClient } from './whatsapp/whatsapp.client.js';
import { WhatsAppController } from './whatsapp/whatsapp.controller.js';
import { TelegramClient } from './channels/telegram.client.js';
import { TelegramController } from './channels/telegram.controller.js';
import { MetaMessagingClient } from './channels/meta-messaging.client.js';
import { MetaMessagingController } from './channels/meta-messaging.controller.js';
import { EmailService } from './channels/email.service.js';
import { EmailInboxService } from './channels/email-inbox.service.js';
import { AcdStore } from './voice/acd.store.js';
import { AriClient } from './voice/ari.client.js';
import { AsteriskConfigService } from './voice/asterisk-config.service.js';
import { IntercomController, VoiceController } from './voice/voice.controller.js';
import { VoiceService } from './voice/voice.service.js';
import { VoiceReportsService } from './voice/voice-reports.service.js';
import { LineStatusService } from './voice/line-status.service.js';
import { VoiceReportScheduleService } from './voice/report-schedule.service.js';
import { VoiceQueuesService } from './voice/queues.service.js';
import { VoiceMetricsService } from './voice/voice-metrics.service.js';
import { VoiceMonitorService } from './voice/monitor.service.js';
import { CodeCallService } from './voice/code-call.service.js';
import { VoiceAnalyticsService } from './voice/voice-analytics.service.js';
import { VoiceQueuesController } from './voice/queues.controller.js';
import { InternalCallsService } from './voice/internal-calls.service.js';
import { DeskPhoneService } from './voice/desk-phone.service.js';
import { DeskWatchService } from './voice/desk-watch.service.js';
import { ExtensionsService } from './voice/extensions.service.js';
import { ConversationCustomerController, CustomersController, TagsController } from './customers/customers.controller.js';
import { CustomersService } from './customers/customers.service.js';
import { AutomationController } from './automation/automation.controller.js';
import { AutomationService } from './automation/automation.service.js';
import { CampaignsController } from './campaigns/campaigns.controller.js';
import { CampaignsService } from './campaigns/campaigns.service.js';
import { PrivacyController } from './privacy/privacy.controller.js';
import { PrivacyPageController } from './privacy/privacy-page.controller.js';
import { IntegrationsController } from './integrations/integrations.controller.js';
import { PublicApiController } from './integrations/public-api.controller.js';
import { ApiKeysService } from './integrations/api-keys.service.js';
import { WebhooksService } from './integrations/webhooks.service.js';
import { PrivacyService } from './privacy/privacy.service.js';
import { PlatformAccessService } from './platform/platform-access.service.js';
import { PlatformController } from './platform/platform.controller.js';
import { PlatformService } from './platform/platform.service.js';
import { TenantStatusService } from './common/tenant-status.service.js';

@Module({
  imports: [
    DatabaseModule,
    JwtModule.register({}),
    // Limite padrão: 120 requisições por minuto em cada rota, por usuário logado (ou por IP, sem login). Rotas sensíveis têm limites menores.
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 120 }]),
  ],
  controllers: [
    HealthController, EnginesController, AuthController, UsersController, DepartmentsController, ChannelsController, QuickRepliesController,
    ConversationsController, WhatsAppCallsController, SuppliersController, ReportsController, DashboardController, AuditController, WebchatController, WhatsAppController, TelegramController, MetaMessagingController,
    FlowsController, SettingsController, MediaController, AiController, UnansweredController, AiBreakerController, IncidentController, AiToolsController, VoiceController, VoiceQueuesController, IntercomController, BackupsController,
    AutomationController, CustomersController, TagsController, ConversationCustomerController, CampaignsController, PrivacyController, PrivacyPageController, IntegrationsController, PublicApiController, PlatformController,
  ],
  providers: [
    PlatformAccessService, PlatformService, TenantStatusService,
    { provide: APP_GUARD, useClass: ClientThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    RedisService, AbuseGuardService, LoginGuardService, TokenVerifier, AuditService, AuthService, UsersService, RealtimeService, AgentsGateway, WebchatGateway,
    MessagingService, RoutingService, ConversationsService, HistoryService, SlaService, WhatsAppCallsService, SuppliersService, ChannelDispatcher, WhatsAppClient, EmbeddedSignupService, TelegramClient, MetaMessagingClient, EmailService, EmailInboxService, VisitorTokenService, VisitorGuard,
    FlowEngine, MediaService, InboundGuardService, FloodGuardService, IncidentService, AiBreakerService, AiService, TranscriptionService, KnowledgeService, UnansweredService, BackupsService, BackupCloudService, ContinuousCopyService,
    AriClient, AcdStore, AsteriskConfigService, VoiceService, VoiceReportsService, VoiceReportScheduleService, VoiceQueuesService, VoiceMetricsService, VoiceAnalyticsService, VoiceMonitorService, CodeCallService, InternalCallsService, DeskPhoneService, DeskWatchService, ExtensionsService, LineStatusService, CustomersService, AutomationService, CampaignsService, PrivacyService, ApiKeysService, WebhooksService,
  ],
})
export class AppModule {}
