import 'dotenv/config';
import path from 'path';
import os from 'os';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? 'production',
  storagePath: process.env.STORAGE_PATH ?? path.join(os.homedir(), '.local', 'music-center'),
  mpvPath: process.env.MPV_PATH ?? 'mpv',
  progressIntervalMs: Number(process.env.PROGRESS_INTERVAL_MS ?? 500),
  cdDevice: process.env.CD_DEVICE || undefined,
  cdWatch: process.env.CD_WATCH !== 'false',
  cdMetadataSource: process.env.CD_METADATA_SOURCE ?? 'musicbrainz',
  cdMetadataBaseUrl: process.env.CD_METADATA_BASE_URL || undefined,
  cdMetadataTimeoutMs: Number(process.env.CD_METADATA_TIMEOUT_MS ?? 5000),
  cdMetadataUserAgent: process.env.CD_METADATA_USER_AGENT ?? 'music-center/1.0.0',
} as const;