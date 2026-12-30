import 'reflect-metadata';
import * as path from 'path';
import * as fs from 'fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { CONFIG } from './config/env';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // Accept raw binary audio uploads (any format, up to 30 MB) for call recordings
  // without interfering with JSON body parsing or webhook rawBody verification.
  app.useBodyParser('raw', {
    type: ['audio/*', 'application/octet-stream', 'application/mp4', 'video/3gpp', 'video/webm', 'video/mp4'],
    limit: '30mb',
  });

  app.enableCors({
    origin: CONFIG.corsOrigin === '*' ? true : CONFIG.corsOrigin.split(',').map(s => s.trim()),
    credentials: true,
  });
  app.enableShutdownHooks();

  // Host the drop-in browser SDK so ANY partner website can load:
  //   <script src="https://<your-api>/sdk/universal-dialer.js"></script>
  const sdkDir = path.resolve(process.cwd(), 'sdk');
  if (fs.existsSync(sdkDir)) {
    app.useStaticAssets(sdkDir, { prefix: '/sdk' });
  }

  // Host reference integration demo only when NOT in production (not our product UI).
  if (CONFIG.nodeEnv !== 'production') {
    const examplesDir = path.resolve(process.cwd(), 'examples');
    if (fs.existsSync(examplesDir)) {
      app.useStaticAssets(examplesDir, { prefix: '/examples' });
    }
  }

  await app.listen(CONFIG.port);
  logger.log(
    `Universal Auto Dialer API running on http://localhost:${CONFIG.port} (provider=${CONFIG.callingProvider})`,
  );
  logger.log(`Partner JS SDK available at http://localhost:${CONFIG.port}/sdk/universal-dialer.js`);
}

bootstrap().catch(err => {
  console.error('Fatal bootstrap error:', err);
  process.exit(1);
});
