/** Last username used on this device, so returning here only asks for a password. */
const KEY = "gt_last_user";

export function lastUser(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function rememberUser(username: string): void {
  try {
    localStorage.setItem(KEY, username);
  } catch {
    /* private mode — the app just asks for the name next time */
  }
}
