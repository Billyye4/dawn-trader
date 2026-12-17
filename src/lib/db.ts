import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "@/generated/prisma/client";
import { env } from "@/lib/env";

// One client per process. In dev, Next.js hot reload re-imports modules,
// so the client is cached on globalThis to avoid opening a new connection each time.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient(): PrismaClient {
  const adapter = new PrismaBetterSqlite3({ url: env.DATABASE_URL });
  // No query plan cache. Each bar upsert in a backfill otherwise stays cached:
  // a 5,500-bar backfill kept about 70 MB on the heap for the life of the
  // worker. Turning it off made no measurable difference to speed, since
  // planning a query is fast next to SQLite's work.
  return new PrismaClient({ adapter, queryPlanCacheMaxSize: 0 });
}

export const db = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = db;
}
