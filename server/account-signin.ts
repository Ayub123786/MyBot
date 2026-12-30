// Email sign-in through the OpenMausBot control plane or Supabase Auth OTP:
// verification runs server-side, so a browser only talks to this server, and a
// server with an empty allow-list does not expose the routes. The result is an
// ordinary local session.
import { createHash, timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { resolveCompanionControlPlaneURL } from "../electron/companion-account-service.mjs";
import { ControlPlaneError, createControlPlaneClient, normalizeAccountEmail, type ControlPlaneClient } from "../electron/control-plane-client.mjs";
import type { Scope } from "./sessions.ts";

/** Who may sign in. `a@b.com` is that address; `@b.com` is everyone at b.com. */
export interface SignInAllowList {
  admins: string[];
  members: string[];
}

/** Commas, spaces or newlines between entries; case does not matter. */
export function parseAllowList(value: string | undefined | null): string[] {
  return (value ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function allowedScopes(rawEmail: string, list: SignInAllowList): Scope[] | null {
  const email = rawEmail.trim().toLowerCase();
  if (!email.includes("@")) return null;
  const matches = (entry: string) => (entry.startsWith("@") ? email.endsWith(entry) && email.length > entry.length : entry === email);
  if (list.admins.some(matches)) return ["admin", "client"];
  if (list.members.some(matches)) return ["client"];
  return null;
}

export function signInEnabled(list: SignInAllowList): boolean {
  return list.admins.length + list.members.length > 0;
}

/** True when any Google account verified by Supabase Auth may sign in (default when Supabase is configured unless disabled or restricted). */
export function googleOpenSignIn(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OMB_GOOGLE_SIGNIN === "0" || env.OMB_GOOGLE_SIGNIN === "restricted") return false;
  if (resolveCompanionControlPlaneURL({ isPackaged: true, environment: env }) || env.OMB_CONTROL_PLANE_URL?.trim()) {
    return false;
  }
  const raw = env.SUPABASE_URL?.trim();
  return Boolean(raw && /^https?:\/\//i.test(raw));
}

export type SignInFailure = { ok: false; status: number; error: string };

export interface EmailSignIn {
  enabled(): boolean;
  googleEnabled(): boolean;
  googleAuthorizeUrl(redirectTo: string): string | null;
  start(email: string): Promise<{ ok: true } | SignInFailure>;
  verify(email: string, code: string): Promise<{ ok: true; email: string; userId: string; scopes: Scope[] } | SignInFailure>;
  verifyAccessToken(accessToken: string): Promise<{ ok: true; email: string; userId: string; scopes: Scope[] } | SignInFailure>;
}

const NOT_WELCOME: SignInFailure = { ok: false, status: 403, error: "this email is not on this server's sign-in list; ask the server's owner to add it" };

const isRateLimit = (error: { status?: number; message?: string }) =>
  error.status === 429 || /rate limit|too many/i.test(error.message ?? "");

const TOO_MANY_ATTEMPTS: SignInFailure = { ok: false, status: 429, error: "too many attempts; wait a minute and request a new code" };

export function createEmailSignIn(options: {
  allow: SignInAllowList | (() => SignInAllowList);
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  client?: ControlPlaneClient;
  supabaseClient?: SupabaseClient;
}): EmailSignIn {
  const env = options.env ?? process.env;
  const allow = () => (typeof options.allow === "function" ? options.allow() : options.allow);
  let controlPlaneClient: ControlPlaneClient | null = options.client ?? null;
  let supabaseClient: SupabaseClient | null = options.supabaseClient ?? null;

  const resolveBackend = ():
    | { kind: "control-plane"; client: ControlPlaneClient }
    | { kind: "supabase"; client: SupabaseClient } => {
    if (controlPlaneClient) return { kind: "control-plane", client: controlPlaneClient };
    const url = resolveCompanionControlPlaneURL({ isPackaged: true, environment: env });
    if (url) {
      controlPlaneClient = createControlPlaneClient({ baseURL: url, fetchImpl: options.fetchImpl });
      return { kind: "control-plane", client: controlPlaneClient };
    }
    if (env.OMB_CONTROL_PLANE_URL?.trim()) {
      throw new Error("OMB_CONTROL_PLANE_URL is set but is not an https address");
    }
    if (supabaseClient) return { kind: "supabase", client: supabaseClient };
    const supabaseUrl = env.SUPABASE_URL?.trim();
    const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim();
    if (supabaseUrl && supabaseKey) {
      supabaseClient = createClient(supabaseUrl, supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        ...(options.fetchImpl ? { global: { fetch: options.fetchImpl } } : {}),
      });
      return { kind: "supabase", client: supabaseClient };
    }
    throw new Error("set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or OMB_CONTROL_PLANE_URL, to send sign-in codes");
  };

  const resolvedSupabaseUrl = (): string | null => {
    if (controlPlaneClient || resolveCompanionControlPlaneURL({ isPackaged: true, environment: env }) || env.OMB_CONTROL_PLANE_URL?.trim()) {
      return null;
    }
    const raw = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
    if (!raw || !/^https?:\/\//i.test(raw)) return null;
    return raw;
  };

  const googleRestricted = () => env.OMB_GOOGLE_SIGNIN === "restricted";
  const googleAllowed = () =>
    env.OMB_GOOGLE_SIGNIN !== "0" &&
    Boolean(resolvedSupabaseUrl()) &&
    (!googleRestricted() || signInEnabled(allow()));

  return {
    enabled: () => signInEnabled(allow()),
    googleEnabled: () => googleAllowed(),
    googleAuthorizeUrl(redirectTo: string) {
      if (!googleAllowed()) return null;
      const base = resolvedSupabaseUrl();
      if (!base) return null;
      const params = new URLSearchParams({ provider: "google", redirect_to: redirectTo });
      return `${base}/auth/v1/authorize?${params.toString()}`;
    },
    async start(rawEmail) {
      const email = normalizeAccountEmail(rawEmail);
      if (!email) return { ok: false, status: 400, error: "enter a valid email address" };
      if (!allowedScopes(email, allow())) return NOT_WELCOME;
      try {
        const backend = resolveBackend();
        if (backend.kind === "supabase") {
          const publicUrl = env.OMB_PUBLIC_URL?.trim().replace(/\/+$/, "");
          const emailRedirectTo = publicUrl ? `${publicUrl}/pair` : undefined;
          const { error } = await backend.client.auth.signInWithOtp({
            email,
            options: {
              shouldCreateUser: true,
              ...(emailRedirectTo ? { emailRedirectTo } : {}),
            },
          });
          if (error) return isRateLimit(error) ? TOO_MANY_ATTEMPTS : unavailable(error);
          return { ok: true };
        }
        await backend.client.requestOTP(email);
        return { ok: true };
      } catch (error) {
        return unavailable(error);
      }
    },
    async verify(rawEmail, code) {
      const email = normalizeAccountEmail(rawEmail);
      if (!email || !allowedScopes(email, allow())) return NOT_WELCOME;
      let backend: ReturnType<typeof resolveBackend>;
      try {
        backend = resolveBackend();
      } catch (error) {
        return unavailable(error);
      }
      if (backend.kind === "supabase") {
        const token = code.replace(/[\s-]+/g, "").trim();
        if (!/^\d{6,8}$/.test(token)) {
          return { ok: false, status: 400, error: "enter the 6- or 8-digit code from the email" };
        }
        try {
          const { data, error } = await backend.client.auth.verifyOtp({
            email,
            token,
            type: "email",
          });
          if (error) {
            if (isRateLimit(error)) return TOO_MANY_ATTEMPTS;
            if (error.status === 400 || error.status === 401 || error.status === 403 || /invalid|expired|otp/i.test(error.message)) {
              return { ok: false, status: 401, error: "that code is wrong or has expired; request a new one" };
            }
            return unavailable(error);
          }
          const verifiedEmail = data.user?.email ?? email;
          const scopes = allowedScopes(verifiedEmail, allow());
          if (!scopes || !data.user) return NOT_WELCOME;
          return { ok: true, email: verifiedEmail, userId: data.user.id || verifiedEmail, scopes };
        } catch (error) {
          return unavailable(error);
        }
      }
      let verified: { accountToken: string; user: { id: string; email: string } };
      try {
        verified = await backend.client.verifyOTP(email, code);
      } catch (error) {
        // The client refuses a malformed code before any request (status 0);
        // the control plane's own "invalid_otp" is a wrong or expired code.
        if (error instanceof ControlPlaneError && error.code === "invalid_otp" && !error.status) {
          return { ok: false, status: 400, error: "enter the 8-digit code from the email" };
        }
        if (error instanceof ControlPlaneError && error.status === 429) return TOO_MANY_ATTEMPTS;
        if (error instanceof ControlPlaneError && (error.status === 400 || error.status === 401 || error.status === 403)) {
          return { ok: false, status: 401, error: "that code is wrong or has expired; request a new one" };
        }
        return unavailable(error);
      }
      void backend.client
        .signOut(verified.accountToken)
        .catch(() => undefined);
      const scopes = allowedScopes(verified.user.email, allow());
      if (!scopes) return NOT_WELCOME;
      return { ok: true, email: verified.user.email, userId: verified.user.id, scopes };
    },
    async verifyAccessToken(rawToken) {
      const accessToken = rawToken.trim();
      if (!accessToken) return { ok: false, status: 400, error: "missing sign-in token; request a new link" };
      let backend: ReturnType<typeof resolveBackend>;
      try {
        backend = resolveBackend();
      } catch (error) {
        return unavailable(error);
      }
      if (backend.kind !== "supabase") {
        return { ok: false, status: 400, error: "link sign-in requires Supabase Auth" };
      }
      try {
        const { data, error } = await backend.client.auth.getUser(accessToken);
        if (error) {
          if (isRateLimit(error)) return TOO_MANY_ATTEMPTS;
          if (error.status === 400 || error.status === 401 || error.status === 403 || /invalid|expired|jwt/i.test(error.message)) {
            return { ok: false, status: 401, error: "that sign-in link has expired or is invalid; request a new one" };
          }
          return unavailable(error);
        }
        const email = normalizeAccountEmail(data.user?.email ?? "");
        const listed = email ? allowedScopes(email, allow()) : null;
        const scopes = listed ?? (!googleRestricted() && email ? (["client"] as Scope[]) : null);
        if (!email || !scopes || !data.user) return NOT_WELCOME;
        return { ok: true, email, userId: data.user.id || email, scopes };
      } catch (error) {
        return unavailable(error);
      }
    },
  };
}

function unavailable(error: unknown): SignInFailure {
  const detail = error instanceof ControlPlaneError ? `${error.code}${error.status ? ` (${error.status})` : ""}` : error instanceof Error ? error.message : String(error);
  return { ok: false, status: 502, error: `the sign-in service could not be reached (${detail}); try again in a moment` };
}

export interface PasswordSignIn {
  enabled(): boolean;
  verify(password: string): { ok: true; scopes: Scope[] } | SignInFailure;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Server-configured admin password sign-in via OMB_SIGNIN_PASSWORD (constant-time SHA-256 comparison). */
export function createPasswordSignIn(options: { env?: NodeJS.ProcessEnv } = {}): PasswordSignIn {
  const env = options.env ?? process.env;
  const configured = () => (env.OMB_SIGNIN_PASSWORD ?? "").trim();
  return {
    enabled: () => configured().length > 0,
    verify(rawPassword) {
      const expected = configured();
      if (!expected) return { ok: false, status: 404, error: "password sign-in is not configured on this server" };
      if (!rawPassword) return { ok: false, status: 400, error: "enter the server password" };
      if (!timingSafeEqual(sha256(rawPassword), sha256(expected))) {
        return { ok: false, status: 401, error: "incorrect password; try again" };
      }
      return { ok: true, scopes: ["admin", "client"] };
    },
  };
}
