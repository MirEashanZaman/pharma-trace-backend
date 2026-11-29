import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import https from 'https';
import http from 'http';

@Injectable()
export class KeepAliveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KeepAliveService.name);
  private timer: NodeJS.Timeout | null = null;
  private warmupTimer: NodeJS.Timeout | null = null;

  onModuleInit() {
    this.startKeepAlive();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.warmupTimer) clearTimeout(this.warmupTimer);
  }

  private startKeepAlive() {
    const isProduction = process.env.NODE_ENV === 'production';
    const explicitUrl = process.env.KEEP_ALIVE_URL;
    const renderUrl = process.env.RENDER_EXTERNAL_URL;

    if (!isProduction && !explicitUrl) {
      this.logger.log('Keep-Alive disabled in non-production environment');
      return;
    }

    const targetUrl =
      explicitUrl || renderUrl || 'https://pharma-trace-backend.onrender.com';
    const pingEndpoint = `${targetUrl.replace(/\/+$/, '')}/health`;

    // Ping every 10 minutes (Render free tier spins down after 15 min idle)
    const intervalMs = 10 * 60 * 1000;

    this.logger.log(
      `Keep-Alive active: sending heartbeat to ${pingEndpoint} every 10m to prevent Render idle spindown`,
    );

    this.timer = setInterval(() => {
      this.sendHeartbeat(pingEndpoint);
    }, intervalMs);

    // Initial warm-up ping after 45 seconds
    this.warmupTimer = setTimeout(() => {
      this.sendHeartbeat(pingEndpoint);
    }, 45 * 1000);
  }

  private sendHeartbeat(urlStr: string) {
    try {
      const parsed = new URL(urlStr);
      const requester = parsed.protocol === 'https:' ? https : http;

      requester
        .get(urlStr, { timeout: 15000 }, (res) => {
          this.logger.log(
            `Render Keep-Alive heartbeat succeeded: HTTP ${res.statusCode}`,
          );
        })
        .on('error', (err) => {
          this.logger.warn(
            `Render Keep-Alive heartbeat failed: ${err.message}`,
          );
        });
    } catch (err: any) {
      this.logger.warn(`Render Keep-Alive URL format error: ${err.message}`);
    }
  }
}
