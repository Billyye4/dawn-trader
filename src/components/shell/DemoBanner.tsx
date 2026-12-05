import { connection } from "next/server";
import { env, isDemoDatabase } from "@/lib/env";

// "Demo data" across the top of every screen when the app runs on a demo
// database, so generated prices are never mistaken for real ones. Read per
// request, not at build time, because `npm run demo` picks the database when
// the server starts.

export async function DemoBanner() {
  await connection();
  if (!isDemoDatabase(env.DATABASE_URL)) return null;
  return (
    <div role="note" className="bg-primary px-6 py-2 text-center text-sm font-medium text-primary-foreground">
      Demo data: made-up symbols and generated prices. Nothing here is real.
    </div>
  );
}
