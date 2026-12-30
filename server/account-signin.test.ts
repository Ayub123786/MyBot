import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { allowedScopes, createEmailSignIn, createPasswordSignIn, parseAllowList, signInEnabled } from "./account-signin.ts";
import { startControlPlaneStub } from "./testing/control-plane-stub.ts";

describe("the sign-in allow-list", () => {
  it("splits on commas, spaces and newlines and ignores case", () => {
    expect(parseAllowList(" Her@Example.test, @Agentada.test\nstaff@example.test ")).toEqual(["her@example.test", "@agentada.test", "staff@example.test"]);
    expect(parseAllowList(undefined)).toEqual([]);
  });

  it("maps addresses and @domains to scopes, and never matches a look-alike domain", () => {
    const list = { admins: ["her@example.test", "@agentada.test"], members: ["staff@example.test", "@partner.test"] };
    expect(allowedScopes("HER@example.test", list)).toEqual(["admin", "client"]);
    expect(allowedScopes("anyone@agentada.test", list)).toEqual(["admin", "client"]);
    expect(allowedScopes("staff@example.test", list)).toEqual(["client"]);
    expect(allowedScopes("x@partner.test", list)).toEqual(["client"]);
    expect(allowedScopes("x@evilagentada.test", list)).toBeNull();
    expect(allowedScopes("x@agentada.test.evil", list)).toBeNull();
    expect(allowedScopes("@agentada.test", list)).toBeNull();
    expect(allowedScopes("stranger@example.test", list)).toBeNull();
    expect(signInEnabled(list)).toBe(true);
    expect(signInEnabled({ admins: [], members: [] })).toBe(false);
  });
});

describe("the exchange with the control plane", () => {
  it("sends a code only to welcome addresses, turns the right code into scopes, and explains the wrong one", async () => {
    const stub = await startControlPlaneStub();
    try {
      const signIn = createEmailSignIn({
        allow: { admins: ["her@example.test"], members: ["@team.test"] },
        env: { ...process.env, OMB_CONTROL_PLANE_URL: stub.url },
      });
      expect(signIn.enabled()).toBe(true);
      expect(await signIn.start("nobody@example.test")).toMatchObject({ ok: false, status: 403 });
      expect(await signIn.start("not an email")).toMatchObject({ ok: false, status: 400 });
      expect(stub.calls).not.toContain("POST /api/auth/email-otp/send-verification-otp");
      expect(await signIn.start("Her@Example.test")).toEqual({ ok: true });
      expect(stub.calls).toContain("POST /api/auth/email-otp/send-verification-otp");

      const wrong = await signIn.verify("her@example.test", "00000000");
      expect(wrong).toMatchObject({ ok: false, status: 401 });
      expect(wrong.ok ? "" : wrong.error).toMatch(/wrong or has expired/);
      expect(await signIn.verify("her@example.test", "12")).toMatchObject({ ok: false, status: 400 });
      expect(await signIn.verify("nobody@example.test", stub.otp)).toMatchObject({ ok: false, status: 403 });

      const admin = await signIn.verify("her@example.test", stub.otp);
      expect(admin).toEqual({ ok: true, email: "her@example.test", userId: "user_stub", scopes: ["admin", "client"] });
      const member = await signIn.verify("someone@team.test", stub.otp);
      expect(member).toMatchObject({ ok: true, scopes: ["client"] });
      await new Promise((r) => setTimeout(r, 50));
      expect(stub.calls.filter((call) => call === "POST /api/auth/sign-out").length).toBe(2);
    } finally {
      await stub.close();
    }
  });

  it("is off with an empty allow-list and says so when the sign-in service is down", async () => {
    const off = createEmailSignIn({ allow: () => ({ admins: [], members: [] }) });
    expect(off.enabled()).toBe(false);
    const down = createEmailSignIn({ allow: { admins: ["a@b.test"], members: [] }, env: { ...process.env, OMB_CONTROL_PLANE_URL: "http://127.0.0.1:9" } });
    expect(await down.start("a@b.test")).toMatchObject({ ok: false, status: 502 });
  });

  it("falls back to Supabase Auth Email OTP when OMB_CONTROL_PLANE_URL is unset", async () => {
    const signInWithOtp = vi.fn(async () => ({ data: { user: null, session: null }, error: null }));
    const verifyOtp = vi.fn(async ({ token }: { token: string }) =>
      token === "123456"
        ? { data: { user: { id: "sb-user-1", email: "bhavyyaa106@gmail.com" }, session: null }, error: null }
        : { data: { user: null, session: null }, error: { message: "Token has expired or is invalid", status: 401 } },
    );
    const getUser = vi.fn(async (jwt: string) =>
      jwt === "valid-jwt"
        ? { data: { user: { id: "sb-user-1", email: "bhavyyaa106@gmail.com" } }, error: null }
        : jwt === "other-jwt"
          ? { data: { user: { id: "sb-user-2", email: "stranger@example.test" } }, error: null }
          : { data: { user: null }, error: { message: "invalid JWT", status: 401 } },
    );
    const supabaseClient = { auth: { signInWithOtp, verifyOtp, getUser } } as unknown as SupabaseClient;
    const signIn = createEmailSignIn({
      allow: { admins: ["bhavyyaa106@gmail.com"], members: [] },
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role",
        OMB_PUBLIC_URL: "https://mybot-2khy.onrender.com/",
      },
      supabaseClient,
    });

    expect(await signIn.start("stranger@example.test")).toMatchObject({ ok: false, status: 403 });
    expect(signInWithOtp).not.toHaveBeenCalled();

    expect(await signIn.start("Bhavyyaa106@gmail.com")).toEqual({ ok: true });
    expect(signInWithOtp).toHaveBeenCalledWith({
      email: "bhavyyaa106@gmail.com",
      options: { shouldCreateUser: true, emailRedirectTo: "https://mybot-2khy.onrender.com/pair" },
    });

    expect(await signIn.verify("bhavyyaa106@gmail.com", "12")).toMatchObject({ ok: false, status: 400 });
    expect(await signIn.verify("bhavyyaa106@gmail.com", "999999")).toMatchObject({ ok: false, status: 401 });
    expect(await signIn.verify("bhavyyaa106@gmail.com", "123 456")).toEqual({
      ok: true,
      email: "bhavyyaa106@gmail.com",
      userId: "sb-user-1",
      scopes: ["admin", "client"],
    });

    expect(await signIn.verifyAccessToken("bad-jwt")).toMatchObject({ ok: false, status: 401 });
    expect(await signIn.verifyAccessToken("other-jwt")).toEqual({
      ok: true,
      email: "stranger@example.test",
      userId: "sb-user-2",
      scopes: ["client"],
    });
    expect(await signIn.verifyAccessToken("valid-jwt")).toEqual({
      ok: true,
      email: "bhavyyaa106@gmail.com",
      userId: "sb-user-1",
      scopes: ["admin", "client"],
    });

    const restrictedSignIn = createEmailSignIn({
      allow: { admins: ["bhavyyaa106@gmail.com"], members: [] },
      env: {
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role",
        OMB_GOOGLE_SIGNIN: "restricted",
      },
      supabaseClient,
    });
    expect(await restrictedSignIn.verifyAccessToken("other-jwt")).toMatchObject({ ok: false, status: 403 });
  });

  it("reports clear errors when neither Supabase nor an https control plane is configured", async () => {
    const unconfigured = createEmailSignIn({ allow: { admins: ["a@b.test"], members: [] }, env: {} });
    const res = await unconfigured.start("a@b.test");
    expect(res).toMatchObject({ ok: false, status: 502 });
    expect(res.ok ? "" : res.error).toContain("SUPABASE_URL");

    const invalid = createEmailSignIn({ allow: { admins: ["a@b.test"], members: [] }, env: { OMB_CONTROL_PLANE_URL: "http://not-https" } });
    const badRes = await invalid.start("a@b.test");
    expect(badRes).toMatchObject({ ok: false, status: 502 });
    expect(badRes.ok ? "" : badRes.error).toContain("OMB_CONTROL_PLANE_URL is set but is not an https address");
  });
});

describe("password sign-in", () => {
  it("verifies OMB_SIGNIN_PASSWORD with constant-time comparison and rejects empty or wrong passwords", () => {
    const off = createPasswordSignIn({ env: {} });
    expect(off.enabled()).toBe(false);
    expect(off.verify("anything")).toMatchObject({ ok: false, status: 404 });

    const on = createPasswordSignIn({ env: { OMB_SIGNIN_PASSWORD: "super-secret-password" } });
    expect(on.enabled()).toBe(true);
    expect(on.verify("")).toMatchObject({ ok: false, status: 400 });
    expect(on.verify("wrong-password")).toMatchObject({ ok: false, status: 401 });
    expect(on.verify("super-secret-password")).toEqual({ ok: true, scopes: ["admin", "client"] });
  });
});

describe("Supabase Google sign-in", () => {
  it("opens Google OAuth to all users when SUPABASE_URL is set, supports restricted mode, and respects OMB_GOOGLE_SIGNIN=0", () => {
    const enabled = createEmailSignIn({
      allow: { admins: ["bhavyyaa106@gmail.com"], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co/" },
    });
    expect(enabled.googleEnabled()).toBe(true);
    expect(enabled.googleAuthorizeUrl("https://mybot-2khy.onrender.com/pair")).toBe(
      "https://proj.supabase.co/auth/v1/authorize?provider=google&redirect_to=https%3A%2F%2Fmybot-2khy.onrender.com%2Fpair",
    );

    const openWithoutAllowList = createEmailSignIn({
      allow: { admins: [], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co" },
    });
    expect(openWithoutAllowList.googleEnabled()).toBe(true);
    expect(openWithoutAllowList.googleAuthorizeUrl("https://mybot-2khy.onrender.com/pair")).toBe(
      "https://proj.supabase.co/auth/v1/authorize?provider=google&redirect_to=https%3A%2F%2Fmybot-2khy.onrender.com%2Fpair",
    );

    const restrictedEmptyList = createEmailSignIn({
      allow: { admins: [], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co", OMB_GOOGLE_SIGNIN: "restricted" },
    });
    expect(restrictedEmptyList.googleEnabled()).toBe(false);
    expect(restrictedEmptyList.googleAuthorizeUrl("https://mybot-2khy.onrender.com/pair")).toBeNull();

    const disabledByFlag = createEmailSignIn({
      allow: { admins: ["bhavyyaa106@gmail.com"], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co", OMB_GOOGLE_SIGNIN: "0" },
    });
    expect(disabledByFlag.googleEnabled()).toBe(false);
    expect(disabledByFlag.googleAuthorizeUrl("https://mybot-2khy.onrender.com/pair")).toBeNull();
  });
});
