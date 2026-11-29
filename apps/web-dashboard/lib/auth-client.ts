import { CSRF_HEADER, readCsrfCookie } from "./csrf";

/**
 * The fetch helper the pre-session auth screens share: register, verify
 * email, forgot password, reset password. Every call is same-origin JSON
 * with the CSRF cookie echo, and every failure carries the HTTP status and
 * the server's stable error code so a screen can branch precisely instead
 * of parsing prose.
 */

export type ApiError = Error & { status?: number; code?: string | null };

export async function authRequest<T = Record<string, unknown>>(path: string, body?: unknown): Promise<T> {
  const csrf = readCsrfCookie();
  const res = await fetch(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    credentials: "include",
    headers: { "content-type": "application/json", ...(csrf ? { [CSRF_HEADER]: csrf } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const error = new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status})`) as ApiError;
    error.status = res.status;
    if (typeof data.code === "string") error.code = data.code;
    throw error;
  }
  return data as T;
}

/** Mirrors lib/server/db.ts `passwordProblem` so the two ends agree. */
export const PASSWORD_MIN_LENGTH = 12;

export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return "Use at least 12 characters";
  if (password.length > 256) return "Use at most 256 characters";
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) return "Include at least one letter and one number";
  return null;
}

export function emailProblem(email: string): string | null {
  if (!email.trim()) return "Enter an email address";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) return "Enter a valid email address";
  return null;
}
