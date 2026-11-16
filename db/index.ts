import { drizzle } from "drizzle-orm/netlify-db";
import * as schema from "./schema.js";

const connect = () => drizzle({ schema });
type Db = ReturnType<typeof connect>;

/** undefined = not probed yet, null = no database in this environment (plain node, tests). */
let instance: Db | null | undefined;

/**
 * The Drizzle client, created on first use. Returns null when the environment
 * has no Netlify Database connection, so the app still runs on `APP_USERS`
 * alone (sign-up and password changes then report they are unavailable).
 */
export function getDb(): Db | null {
  if (instance !== undefined) return instance;
  if (!process.env.NETLIFY_DB_URL) return (instance = null);
  const db = connect();
  instance = db;
  return db;
}
