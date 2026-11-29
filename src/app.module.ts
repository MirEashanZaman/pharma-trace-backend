import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';

import { AppController } from './app.controller';
import { AppService } from './app.service';

import { DrugsModule } from './drugs/drugs.module';
import { DrugEventsModule } from './events/drug-events.module';
import { IotModule } from './iot/iot.module';
import { LedgerModule } from './ledger/ledger.module';
import { BlockchainModule } from './blockchain/blockchain.module';
import { AuthModule } from './auth/auth.module';
import { ComplianceModule } from './compliance/compliance.module';
import { RedisModule } from './redis/redis.module';
import { MailModule } from './mail/mail.module';
import { HealthModule } from './health/health.module';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 120,
      },
    ]),

    TypeOrmModule.forRoot(
      process.env.DATABASE_URL
        ? {
            type: 'postgres',
            url: process.env.DATABASE_URL,
            autoLoadEntities: true,
            synchronize:
              process.env.DB_SYNCHRONIZE === 'true' ||
              process.env.NODE_ENV !== 'production',
            ssl:
              process.env.DB_SSL === 'false'
                ? false
                : { rejectUnauthorized: false },
          }
        : {
            type: 'postgres',
            host: process.env.DB_HOST || 'localhost',
            port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 5432,
            username: process.env.DB_USERNAME || 'postgres',
            password: process.env.DB_PASSWORD || '12345',
            database: process.env.DB_DATABASE || 'pharma_trace',
            autoLoadEntities: true,
            synchronize:
              process.env.DB_SYNCHRONIZE === 'true' ||
              process.env.NODE_ENV !== 'production',
            ssl:
              process.env.DB_SSL === 'true'
                ? { rejectUnauthorized: false }
                : false,
          },
    ),

    RedisModule,
    MailModule,
    DrugsModule,
    DrugEventsModule,
    IotModule,
    LedgerModule,
    BlockchainModule,
    AuthModule,
    ComplianceModule,
    HealthModule,
  ],

  controllers: [AppController],

  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
