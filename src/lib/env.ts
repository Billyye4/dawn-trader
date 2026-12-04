import { z } from "zod";

// Every environment variable the app reads is declared here, so a missing or
// malformed value fails loudly at startup instead of deep inside a request.
// Keep .env.example in step with this schema.
export const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .startsWith("file:", { message: "DATABASE_URL must be a SQLite file: URL" }),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  return result.data;
}

export const env = parseEnv(process.env);
