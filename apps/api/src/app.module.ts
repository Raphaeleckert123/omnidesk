import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { ClientThrottlerGuard } from './common/throttler.guard.js';
import { AiController } from './ai/ai.controller.js';
import { AiService } from './ai/ai.service.js';
import { KnowledgeService } from './ai/knowledge.service.js';
import { AuditController } from './audit/audit.controller.js';
import { AuditService } from './audit/audit.service.js';
import { BackupsController } from './backups/backups.controller.js';
import { BackupsService } from './backups/backups.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { LoginGuardService } from './auth/login-guard.service.js';
import { RedisService } from './common/redis.service.js';
import { ChannelsController } from './channels/channels.controller.js';
import { JwtAuthGuard, RolesGuard, TokenVerifier } from './common/guards.js';
import { ChannelDispatcher } from './conversations/channel-dispatcher.service.js';
import { ConversationsController } from './conversations/conversations.controller.js';
import { ConversationsService } from './conversations/conversations.service.js';
import { MessagingService } from './conversations/messaging.service.js';
import { RoutingService } from './conversations/routing.service.js';
import { DashboardController } from './dashboard/dashboard.controller.js';
import { DatabaseModule } from './database.module.js';
import { DepartmentsController } from './departments/departments.controller.js';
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
import { PlatformAccessService } from './platform/platform-access.service.js';
import { PlatformController } from './platform/platform.controller.js';
import { PlatformService } from './platform/platform.service.js';
import { TenantStatusService } from './common/tenant-status.service.js';
import { EmbeddedSignupService } from './whatsapp/embedded-signup.service.js';
import { WhatsAppClient } from './whatsapp/whatsapp.client.js';
import { WhatsAppController } from './whatsapp/whatsapp.controller.js';

@Module({
  imports: [
    DatabaseModule,
    JwtModule.register({}),
    // Limite padrão: 120 requisições por minuto por IP. Rotas sensíveis têm limites menores.
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 120 }]),
  ],
  controllers: [
    HealthController, AuthController, UsersController, DepartmentsController, ChannelsController, QuickRepliesController,
    ConversationsController, DashboardController, AuditController, WebchatController, WhatsAppController,
    FlowsController, SettingsController, MediaController, AiController, BackupsController, PlatformController,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ClientThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    RedisService, LoginGuardService, TokenVerifier, AuditService, AuthService, UsersService, RealtimeService, AgentsGateway, WebchatGateway,
    MessagingService, RoutingService, ConversationsService, ChannelDispatcher, WhatsAppClient, VisitorTokenService, VisitorGuard,
    FlowEngine, MediaService, AiService, KnowledgeService, BackupsService, EmbeddedSignupService,
    PlatformAccessService, PlatformService, TenantStatusService,
  ],
})
export class AppModule {}
