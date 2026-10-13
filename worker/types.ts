export interface Bindings {
  DB: D1Like;
  ASSETS: { fetch(request: Request): Promise<Response> };
  FREEBUFF_CLIENT_ID: string;
  FREEBUFF_ISSUER: string;
  APP_ORIGIN: string;
  /** Entra ID app registration (public client, PKCE) for Graph sync. */
  ONEDRIVE_CLIENT_ID?: string;
  /** Tenant ID or domain (e.g. "ferhr.onmicrosoft.com") — not /common. */
  ONEDRIVE_TENANT?: string;
}

export interface User {
  sub: string;
  email?: string;
  name?: string;
}

/** Minimal D1 surface used by the worker (avoids depending on generated types). */
interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Like {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<{ results: unknown[] }>;
  exec(sql: string): Promise<unknown>;
}
