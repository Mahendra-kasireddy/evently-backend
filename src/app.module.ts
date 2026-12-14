import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import configuration from './config/configuration';
import { envValidationSchema } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { HealthModule } from './health/health.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { LoggingInterceptor } from './common/utils/logging.interceptor';
import { RequestIdMiddleware } from './common/middleware/request-id.middleware';
import { AuthModule } from './modules/auth/auth.module';
import { UserModule } from './modules/user/user.module';
import { PlanEventModule } from './modules/plan-event/plan-event.module';
import { PackageModule } from './modules/package/package.module';
import { OrganizerModule } from './modules/organizer/organizer.module';
import { BookingModule } from './modules/booking/booking.module';
import { ContentModule } from './modules/content/content.module';
import { MetadataModule } from './modules/metadata/metadata.module';
import { NotificationModule } from './modules/notification/notification.module';
import { QuoteModule } from './modules/quote/quote.module';
import { HomeModule } from './modules/home/home.module';
import { PlanModule } from './modules/plan/plan.module';
import { UploadModule } from './modules/upload/upload.module';
import { SubvendorModule } from './modules/subvendor/subvendor.module';
import { InvitationModule } from './modules/invitation/invitation.module';
import { IdeaModule } from './modules/idea/idea.module';
import { ContactModule } from './modules/contact/contact.module';
import { OfferModule } from './modules/offer/offer.module';
import { SearchModule } from './modules/search/search.module';
import { ReviewModule } from './modules/review/review.module';
import { MessageModule } from './modules/message/message.module';
import { CouponModule } from './modules/coupon/coupon.module';
import { PaymentModule } from './modules/payment/payment.module';
import { PublicEventModule } from './modules/public-event/public-event.module';
import { AdminModule } from './modules/admin/admin.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';

@Module({
  imports: [
    // Global typed + validated config
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: [configuration],
      validationSchema: envValidationSchema,
      validationOptions: { abortEarly: true },
    }),

    // MongoDB
    DatabaseModule,

    // Redis 7 + BullMQ (shared connection for all queues/processors)
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('redis.host'),
          port: config.get<number>('redis.port'),
          password: config.get<string>('redis.password'),
          db: config.get<number>('redis.db'),
          // `{}` = TLS with default verification; undefined = plaintext.
          ...(config.get<boolean>('redis.tls') ? { tls: {} } : {}),
        },
        prefix: config.get<string>('redis.prefix'),
      }),
    }),

    // Rate limiting — 100 req / 60s per IP by default
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),

    HealthModule,

    // Feature modules
    AuthModule,
    UserModule,
    PlanEventModule,
    PackageModule,
    OrganizerModule,
    BookingModule,
    ContentModule,
    MetadataModule,
    NotificationModule,
    QuoteModule,
    HomeModule,
    PlanModule,
    UploadModule,
    SubvendorModule,
    InvitationModule,
    IdeaModule,
    ContactModule,
    OfferModule,
    SearchModule,
    ReviewModule,
    MessageModule,
    CouponModule,
    PaymentModule,
    PublicEventModule,
    WishlistModule,
    AdminModule,
    // ChatModule — still a stub
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
    // Order matters: rate-limit, then authenticate. JwtAuthGuard honours @Public().
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
})
export class AppModule implements NestModule {
  // Assign a correlation ID to every request before guards/interceptors run.
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
