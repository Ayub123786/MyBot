import { useEffect, useState } from "react";
import { APP_NAME } from "../../shared/brand.js";
import { DesktopWorkspaceSwitcher } from "../components/DesktopWorkspaceSwitcher";

import {
  consumeOAuthDestination,
  defaultDeviceLabel,
  isConnected,
  newAttemptId,
  pairWithCode,
  readSessionState,
  reasonWorthShowing,
  signInWithPassword,
  startEmailSignIn,
  startGoogleSignIn,
  takeSupabaseAccessTokenFromLocation,
  verifyEmailSignIn,
  verifyEmailToken,
  type EnvironmentDescriptor,
  type SessionState,
} from "../lib/session";
import { pairedDestination } from "../lib/phone-pairing";

const input = "mt-1 w-full rounded-md border border-hairline/40 bg-inset px-3 py-2 text-[14px] text-ink outline-none focus:border-accent-border";
const button = "mt-5 w-full rounded-md bg-accent px-4 py-2 text-[14px] font-medium text-accent-ink disabled:opacity-50";
const fieldLabel = "mt-4 block text-[12px] font-medium text-ink-secondary";

/** Only the desktop app pairs from a link at once; a browser asks, so a sent link cannot sign it in unseen. */
export function pairsAutomatically(initialCode: string | null, desktop = typeof window !== "undefined" && Boolean(window.ogb?.workspaces)): boolean {
  return Boolean(initialCode) && desktop;
}

export function pairIntro({ mode, sent, email, cloudHome, googleSignIn, googleOnly }: { mode: "password" | "email" | "code" | null; sent: boolean; email: string; cloudHome: boolean; googleSignIn?: boolean; googleOnly?: boolean }): string {
  if (googleOnly) return "Sign in with your Google account to continue.";
  if (mode === "email" && sent) return `We emailed a sign-in link and code to ${email}. Click the link in the email or enter the code below.`;
  if (googleSignIn && mode === "password") return "Continue with Google or enter the server password to sign in.";
  if (googleSignIn && mode === "email") return "Continue with Google, or enter your email for a one-time code.";
  if (googleSignIn && mode === "code") return "Continue with Google, or enter the pairing code shown on the server.";
  if (mode === "password") return "Enter the server password to sign in.";
  if (mode === "email") return "Enter your email and we will send you a sign-in link or one-time code.";
  if (cloudHome) return `To open the Cloud, choose Open the Cloud in the ${APP_NAME} app on your computer (Settings → ${APP_NAME} Cloud), or Use in your browser on your Plan page. Have a pairing code? Enter it below.`;
  return "Enter the pairing code shown on the server. Codes work once and expire after five minutes.";
}

export function PairPage({ initialCode, initialEmail = null, reason }: { initialCode: string | null; initialEmail?: string | null; reason?: string }) {
  const [code, setCode] = useState(initialCode ?? "");
  const [label, setLabel] = useState(defaultDeviceLabel());
  const [environment, setEnvironment] = useState<EnvironmentDescriptor | null>(null);
  const [session, setSession] = useState<SessionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState(() => newAttemptId());
  const [mode, setMode] = useState<"password" | "email" | "code" | null>(initialCode ? "code" : null);
  const [email, setEmail] = useState(initialEmail ?? "");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [opening, setOpening] = useState(() => pairsAutomatically(initialCode));

  useEffect(() => {
    if (!opening || !initialCode) return;
    let active = true;
    void pairWithCode({ code: initialCode, label, attemptId }).then((result) => {
      if (!active) return;
      if (result.ok) { location.replace(pairedDestination(location.search)); return; }
      setOpening(false);
      setError(result.error);
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const callback = takeSupabaseAccessTokenFromLocation();
    if (callback) {
      if ("error" in callback) {
        setError(callback.error);
      } else {
        setOpening(true);
        void verifyEmailToken({ accessToken: callback.accessToken, label }).then((result) => {
          if (result.ok) {
            location.replace(consumeOAuthDestination() ?? pairedDestination(location.search));
            return;
          }
          setOpening(false);
          setError(result.error);
        });
      }
    }
    void fetch("/.well-known/openmausbot/environment")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: EnvironmentDescriptor | null) => {
        setEnvironment(d);
        setMode((current) => current ?? (d?.capabilities.passwordSignIn ? "password" : d?.capabilities.emailSignIn ? "email" : "code"));
      })
      .catch(() => {
        setEnvironment(null);
        setMode((current) => current ?? "code");
      });
    void readSessionState().then(setSession);
  }, []);

  const connected = isConnected(session);
  const emailOffered = environment?.capabilities.emailSignIn === true;
  const googleOffered = environment?.capabilities.googleSignIn === true;
  const passwordOffered = environment?.capabilities.passwordSignIn === true;
  const googleOnly = googleOffered && (environment?.capabilities.googleOnly === true || (!emailOffered && !passwordOffered));
  const cloudHome = environment?.capabilities.cloudHome === true;

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await pairWithCode({ code, label, attemptId });
    setBusy(false);
    if (result.ok) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setError(result.error);
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await signInWithPassword({ password, label });
    setBusy(false);
    if (result.ok) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setError(result.error);
  }

  async function submitEmail(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = sent ? await verifyEmailSignIn({ email, code: otp, label }) : await startEmailSignIn(email);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (sent) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setSent(true);
  }

  function switchMode(next: "password" | "email" | "code") {
    setMode(next);
    setError(null);
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-app px-6 text-ink">
      <div className="absolute left-3 top-12 max-w-[280px]"><DesktopWorkspaceSwitcher /></div>
      <div className="w-full max-w-[420px]">
        {opening ? (
          <p role="status" className="text-[20px] font-semibold">{cloudHome ? "Opening the Cloud…" : `Connecting to ${environment?.label ?? `this ${APP_NAME}`}…`}</p>
        ) : <>
        <h1 className="text-[20px] font-semibold">{cloudHome ? "My Cloud" : `${googleOnly || mode === "email" || mode === "password" ? "Sign in to" : "Connect to"} ${environment?.label ?? `this ${APP_NAME}`}`}</h1>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-secondary">
          {environment && !cloudHome ? `Version ${environment.version} on ${environment.platform}. ` : ""}
          {pairIntro({ mode, sent, email, cloudHome, googleSignIn: googleOffered, googleOnly })}
        </p>
        {reasonWorthShowing(reason) && !connected ? <p className="mt-3 text-[13px] text-ink-secondary">{reasonWorthShowing(reason)}</p> : null}
        {error && cloudHome && initialCode ? <p className="mt-3 text-[13px] text-ink-secondary">This link has expired or was already used. In the {APP_NAME} app on your computer, open Settings → {APP_NAME} Cloud and choose Open the Cloud.</p> : null}
        </>}
        {opening ? null : connected ? (
          <p className="mt-4 text-[13.5px]">
            This browser is already connected.{" "}
            <a href="/" className="text-accent underline">
              Open the app
            </a>
          </p>
        ) : (
          <>
            {googleOffered ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    startGoogleSignIn(pairedDestination(location.search));
                  }}
                  className="mt-5 flex w-full items-center justify-center gap-2.5 rounded-md border border-hairline/60 bg-white px-4 py-2.5 text-[14px] font-medium text-[#1f1f1f] shadow-sm transition hover:bg-[#f8f9fa]"
                >
                  <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" aria-hidden="true">
                    <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.46a5.52 5.52 0 0 1-2.4 3.62v3.01h3.88c2.27-2.09 3.55-5.17 3.55-8.66Z" />
                    <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.94-2.91l-3.88-3.01c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.11A12 12 0 0 0 12 24Z" />
                    <path fill="#FBBC05" d="M5.28 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.28V6.61H1.28a12 12 0 0 0 0 10.78l4-3.11Z" />
                    <path fill="#EA4335" d="M12 4.77c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.11c.95-2.84 3.6-4.95 6.72-4.95Z" />
                  </svg>
                  Continue with Google
                </button>
                {error && googleOnly ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
                {!googleOnly ? (
                  <div className="mt-5 flex items-center gap-3 text-[12px] text-ink-secondary">
                    <span className="h-px flex-1 bg-hairline/40" />
                    <span>or</span>
                    <span className="h-px flex-1 bg-hairline/40" />
                  </div>
                ) : null}
              </>
            ) : null}
            {googleOnly ? null : mode === "password" ? (
          <form onSubmit={submitPassword}>
            <label className={fieldLabel} htmlFor="signin-password">
              Password
            </label>
            <input
              id="signin-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className={input}
            />
            <label className={fieldLabel} htmlFor="signin-password-label">
              This device
            </label>
            <input id="signin-password-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !password} className={button}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            {emailOffered ? (
              <button type="button" onClick={() => switchMode("email")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                Sign in with email instead
              </button>
            ) : null}
            <button type="button" onClick={() => switchMode("code")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
              Have a pairing code instead?
            </button>
          </form>
        ) : mode === "email" ? (
          <form onSubmit={submitEmail}>
            <label className={fieldLabel} htmlFor="signin-email">
              Email
            </label>
            <input
              id="signin-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setSent(false);
                setOtp("");
              }}
              autoComplete="email"
              inputMode="email"
              spellCheck={false}
              className={input}
            />
            {sent ? (
              <>
                <label className={fieldLabel} htmlFor="signin-code">
                  Code from the email
                </label>
                <input
                  id="signin-code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  placeholder="123456"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  spellCheck={false}
                  className={`${input} font-mono text-[15px] tracking-[0.12em]`}
                />
                <label className={fieldLabel} htmlFor="signin-label">
                  This device
                </label>
                <input id="signin-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
              </>
            ) : null}
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !email.includes("@") || (sent && otp.replace(/\D/g, "").length < 6)} className={button}>
              {busy ? (sent ? "Signing in…" : "Sending…") : sent ? "Sign in" : "Send code"}
            </button>
            {sent ? (
              <button type="button" onClick={() => setSent(false)} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                Send a new code
              </button>
            ) : null}
            <button type="button" onClick={() => switchMode("code")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
              Have a pairing code instead?
            </button>
            {passwordOffered ? (
              <button type="button" onClick={() => switchMode("password")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                Sign in with password instead
              </button>
            ) : null}
          </form>
        ) : (
          <form onSubmit={submitCode}>
            <label className={fieldLabel} htmlFor="pair-code">
              Pairing code
            </label>
            <input
              id="pair-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setAttemptId(newAttemptId());
              }}
              placeholder="XXXX-XXXX-XXXX"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${input} font-mono text-[15px] tracking-[0.12em]`}
            />
            <label className={fieldLabel} htmlFor="pair-label">
              This device
            </label>
            <input id="pair-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || code.replace(/[^a-z0-9]/gi, "").length < 12} className={button}>
              {busy ? "Connecting…" : "Connect"}
            </button>
            {passwordOffered ? (
              <button type="button" onClick={() => switchMode("password")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                Sign in with password instead
              </button>
            ) : null}
            {emailOffered ? (
              <button type="button" onClick={() => switchMode("email")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                Sign in with your email instead
              </button>
            ) : null}
          </form>
        ) /* end non-googleOnly modes */}
        </>
        )}
      </div>
    </main>
  );
}
