import 'dotenv/config';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? 'production',
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
} as const;