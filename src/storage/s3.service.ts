import { Injectable, Logger } from '@nestjs/common';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  detectAudioExtension,
  generateRecordingFilename,
  S3CallRecord,
} from '../common/call-record';
import { CONFIG } from '../config/env';

@Injectable()
export class S3StorageService {
  private readonly logger = new Logger(S3StorageService.name);
  private readonly client: S3Client | null;

  constructor() {
    if (!CONFIG.awsS3Bucket) {
      this.client = null;
      return;
    }

    const useStaticCreds = Boolean(CONFIG.awsAccessKeyId && CONFIG.awsSecretAccessKey);
    this.client = new S3Client({
      region: CONFIG.awsRegion,
      // When access keys are omitted on EC2, AWS SDK automatically uses the instance IAM Role.
      ...(useStaticCreds
        ? {
            credentials: {
              accessKeyId: CONFIG.awsAccessKeyId,
              secretAccessKey: CONFIG.awsSecretAccessKey,
            },
          }
        : {}),
    });
    this.logger.log(
      `S3 storage enabled: s3://${CONFIG.awsS3Bucket}/${CONFIG.awsS3Prefix} (region=${CONFIG.awsRegion}, auth=${useStaticCreds ? 'keys' : 'iam_role'})`,
    );
  }

  isEnabled(): boolean {
    return this.client !== null && Boolean(CONFIG.awsS3Bucket);
  }

  private prefix(): string {
    return CONFIG.awsS3Prefix === '/' ? '' : CONFIG.awsS3Prefix;
  }

  async uploadCallMetadata(record: S3CallRecord, idKey: string): Promise<string | null> {
    if (!this.client) return null;
    const key = `${this.prefix()}${record.date}/${idKey}.json`;
    await this.client.send(
      new PutObjectCommand({
        Bucket: CONFIG.awsS3Bucket,
        Key: key,
        Body: JSON.stringify(record, null, 2),
        ContentType: 'application/json; charset=utf-8',
      }),
    );
    return key;
  }

  async uploadRecordingBuffer(
    dateFolder: string,
    filename: string,
    buffer: Buffer,
    contentType = 'audio/mpeg',
  ): Promise<string | null> {
    if (!this.client) return null;
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '');
    const key = `${this.prefix()}${dateFolder}/recordings/${safeName}`;
    await this.client.send(
      new PutObjectCommand({
        Bucket: CONFIG.awsS3Bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      }),
    );
    return key;
  }

  async downloadAndUploadRecording(
    dateFolder: string,
    sourceUrl: string,
  ): Promise<{ key: string | null; filename: string; contentType: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetch(sourceUrl, { signal: controller.signal });
      if (!res.ok) throw new Error(`Recording download failed: HTTP ${res.status}`);
      const arrayBuf = await res.arrayBuffer();
      const contentType = res.headers.get('content-type') || 'application/octet-stream';
      const ext = detectAudioExtension(sourceUrl, contentType);
      const filename = generateRecordingFilename(ext);
      const key = await this.uploadRecordingBuffer(
        dateFolder,
        filename,
        Buffer.from(arrayBuf),
        contentType,
      );
      return { key, filename, contentType };
    } finally {
      clearTimeout(timeout);
    }
  }
}
