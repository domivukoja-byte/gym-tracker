import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Accounts created in the app (sign-up) or whose password was changed in the
 * app. A row here takes precedence over an `APP_USERS` entry of the same name.
 * Only a salted PBKDF2 hash of the password is stored, never the password.
 */
export const accounts = pgTable("accounts", {
  username: text().primaryKey(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
