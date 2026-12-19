import {z} from 'zod';

const environment = z.object({
  NODE_ENV: z.enum(['production', 'development', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.url(),
  APP_ORIGIN: z.url().optional(),
  SESSION_SECRET: z.string().min(32),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(4).default(0),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SMTP_REQUIRE_TLS: z.enum(['true', 'false']).optional().transform((value) => value === undefined ? undefined : value === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().min(1),
});

export function loadConfig(input: NodeJS.ProcessEnv) {
  const parsed = environment.safeParse(input);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new Error(`Missing or invalid configuration: ${keys.join(', ')}`);
  }
  const output = parsed.data;
  if (output.NODE_ENV === 'production' && !output.APP_ORIGIN) throw new Error('APP_ORIGIN is required in production.');
  if (output.NODE_ENV === 'production' && output.SESSION_SECRET.startsWith('replace-with-')) {
    throw new Error('SESSION_SECRET must replace the example value in production.');
  }
  const origin = new URL(output.APP_ORIGIN ?? `http://localhost:${output.PORT}`);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password
      || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('APP_ORIGIN must be a plain HTTP(S) origin.');
  }
  if (output.NODE_ENV === 'production' && origin.protocol !== 'https:') {
    throw new Error('APP_ORIGIN must use HTTPS in production.');
  }
  if (Boolean(output.SMTP_USER) !== Boolean(output.SMTP_PASSWORD)) throw new Error('SMTP_USER and SMTP_PASSWORD must be set together.');
  return {...output, origin: origin.origin, secureCookies: origin.protocol === 'https:'};
}

export type Config = ReturnType<typeof loadConfig>;
