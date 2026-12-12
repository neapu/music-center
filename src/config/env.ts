import 'dotenv/config';
import path from 'path';
import os from 'os';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? 'production',
  storagePath: process.env.STORAGE_PATH ?? path.join(os.homedir(), '.local', 'music-center'),
  mpvPath: process.env.MPV_PATH ?? 'mpv',
  progressIntervalMs: Number(process.env.PROGRESS_INTERVAL_MS ?? 500),
} as const;