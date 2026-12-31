// Pre-auth email OTP / magic-link and password sign-in routes, called before the session auth gate in server/index.ts.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EmailSignIn, PasswordSignIn } from "../account-signin.ts";
import { environmentDescriptor } from "../environment.ts";
import type { json as jsonFn, readBody as readBodyFn } from "../harness/http.ts";
import { labelFromUserAgent, requestOrigin, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";

export interface AccountAuthDeps {
  cloudHome: boolean;
  hostedWorkspace?: boolean;
  remoteAccessRefusal?: () => string | null | undefined;
  publicUrl?: () => string | null;
  cloudPersonalRefusal: string;
  emailSignIn: EmailSignIn;
  passwordSignIn: PasswordSignIn;
  googleOnly?: boolean | (() => boolean);
  sessions: SessionRegistry;
  sessionCookie: string;
  environmentBase: () => Omit<Parameters<typeof environmentDescriptor>[0], "emailSignIn" | "googleSignIn" | "googleOnly" | "passwordSignIn">;
  json: typeof jsonFn;
  readBody: typeof readBodyFn;
}

export interface AccountAuthContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
}

const PASSWORD_PATH = "/api/auth/password";
const EMAIL_START_PATH = "/api/auth/email/start";
const EMAIL_VERIFY_PATH = "/api/auth/email/verify";
const GOOGLE_START_PATH = "/api/auth/google/start";

const GOOGLE_ONLY_ERROR = "Sign in with Google is required on this server.";

/** Handle pre-auth email, Google OAuth, and password sign-in requests; returns true if the request was answered. */
export function createAccountAuthHandler(deps: AccountAuthDeps): (ctx: AccountAuthContext) => Promise<boolean> {
  const { cloudHome, hostedWorkspace, remoteAccessRefusal, publicUrl, cloudPersonalRefusal, emailSignIn, passwordSignIn, googleOnly, sessions, sessionCookie, environmentBase, json, readBody } = deps;
  const isGoogleOnly = () => !cloudHome && !hostedWorkspace && emailSignIn.googleEnabled()
    && (googleOnly === undefined ? process.env.OMB_GOOGLE_ONLY !== "0" : typeof googleOnly === "function" ? googleOnly() : googleOnly);

  return async ({ req, res, method, path }) => {
    if (method === "GET" && path === GOOGLE_START_PATH) {
      if (hostedWorkspace) { json(res, 403, { error: "Sign in through the workspace portal." }); return true; }
      if (cloudHome) { json(res, 403, { error: cloudPersonalRefusal, code: "cloud_personal" }); return true; }
      const refusal = remoteAccessRefusal?.();
      if (refusal) { json(res, 403, { error: refusal, code: "managed_policy" }); return true; }
      const origin = (publicUrl?.() || requestOrigin(req))?.replace(/\/+$/, "");
      const authorizeUrl = origin ? emailSignIn.googleAuthorizeUrl(`${origin}/pair`) : null;
      if (!emailSignIn.googleEnabled() || !authorizeUrl) {
        json(res, 404, { error: "Google sign-in is not configured on this server" });
        return true;
      }
      res.writeHead(302, { location: authorizeUrl, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end();
      return true;
    }

    if (method !== "POST") return false;
    const isPassword = path === PASSWORD_PATH;
    const isEmailStart = path === EMAIL_START_PATH;
    const isEmailVerify = path === EMAIL_VERIFY_PATH;
    if (!isPassword && !isEmailStart && !isEmailVerify) return false;

    // Never on a Cloud home: it is personal, and the owner's devices sign in through the Admin.
    if (cloudHome) {
      json(res, 403, { error: cloudPersonalRefusal, code: "cloud_personal" });
      return true;
    }

    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)" });
      return true;
    }

    const source = requestSource(req);
    const allowed = sessions.attemptAllowed(source);
    if (!allowed.ok) {
      json(res, 429, { error: `too many failed sign-in attempts from your address; try again in ${Math.ceil(allowed.retryAfterMs / 1000)}s` });
      return true;
    }

    if (isPassword) {
      if (isGoogleOnly()) {
        json(res, 403, { error: GOOGLE_ONLY_ERROR });
        return true;
      }
      if (!passwordSignIn.enabled()) {
        json(res, 404, { error: "password sign-in is not configured on this server" });
        return true;
      }
      const body = await readBody(req);
      const password = typeof body?.password === "string" ? body.password : "";
      const label = typeof body?.label === "string" ? body.label : "";
      const verified = passwordSignIn.verify(password);
      if (!verified.ok) {
        if (verified.status === 401 || verified.status === 403) sessions.noteFailure(source);
        json(res, verified.status, { error: verified.error });
        return true;
      }
      sessions.clearFailures(source);
      const issued = sessions.issue({ label: label.trim() || labelFromUserAgent(req.headers["user-agent"]), scopes: verified.scopes });
      const environment = environmentDescriptor({
        ...environmentBase(),
        emailSignIn: emailSignIn.enabled(),
        googleSignIn: emailSignIn.googleEnabled(),
        googleOnly: false,
        passwordSignIn: true,
      });
      const secure = requestOrigin(req)?.startsWith("https://") === true;
      res.setHeader("set-cookie", serializeSessionCookie(sessionCookie, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
      json(res, 200, { session: issued.session, environment });
      return true;
    }

    if (isEmailStart) {
      if (isGoogleOnly()) {
        json(res, 403, { error: GOOGLE_ONLY_ERROR });
        return true;
      }
      if (!emailSignIn.enabled()) {
        json(res, 404, { error: "email sign-in is not set up on this server; use a pairing code" });
        return true;
      }
    }

    const body = await readBody(req);
    const email = typeof body?.email === "string" ? body.email : "";
    if (isEmailStart) {
      const started = await emailSignIn.start(email);
      if (!started.ok) {
        if (started.status === 403) sessions.noteFailure(source);
        json(res, started.status, { error: started.error });
        return true;
      }
      json(res, 200, { ok: true });
      return true;
    }

    const accessToken = typeof body?.accessToken === "string" ? body.accessToken.trim() : "";
    const code = typeof body?.code === "string" ? body.code : "";
    const label = typeof body?.label === "string" ? body.label : "";
    if (!accessToken && isGoogleOnly()) {
      json(res, 403, { error: GOOGLE_ONLY_ERROR });
      return true;
    }
    if (accessToken ? !emailSignIn.googleEnabled() && !emailSignIn.enabled() : !emailSignIn.enabled()) {
      json(res, 404, { error: "email sign-in is not set up on this server; use a pairing code" });
      return true;
    }
    const verified = accessToken ? await emailSignIn.verifyAccessToken(accessToken) : await emailSignIn.verify(email, code);
    if (!verified.ok) {
      if (verified.status === 401 || verified.status === 403) sessions.noteFailure(source);
      console.warn(`email sign-in refused from ${source}: ${verified.error}`);
      json(res, verified.status, { error: verified.error });
      return true;
    }
    sessions.clearFailures(source);
    const issued = sessions.issue({
      label: label.trim() || labelFromUserAgent(req.headers["user-agent"]),
      scopes: verified.scopes,
      userId: verified.userId,
      email: verified.email,
    });
    const restrictedToGoogle = isGoogleOnly();
    const environment = environmentDescriptor({
      ...environmentBase(),
      emailSignIn: !restrictedToGoogle && emailSignIn.enabled(),
      googleSignIn: emailSignIn.googleEnabled(),
      googleOnly: restrictedToGoogle,
      passwordSignIn: !restrictedToGoogle && passwordSignIn.enabled(),
    });
    const secure = requestOrigin(req)?.startsWith("https://") === true;
    res.setHeader("set-cookie", serializeSessionCookie(sessionCookie, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
    json(res, 200, { session: issued.session, environment });
    return true;
  };
}
