import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createEmailSignIn } from "./account-signin.ts";
import { createOpenAIChatRuntime } from "./drivers/openai-chat.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createAccountAuthHandler } from "./routes/account-auth.ts";
import { createProfileRoutes } from "./routes/profile.ts";
import { createUserKeyRoutes } from "./routes/user-keys.ts";
import { PASS } from "./routes/table.ts";
import { SessionRegistry } from "./sessions.ts";
import { personKey } from "./person-key.ts";
import { UserKeyStore, userKeyOwner, userKeyOwnerFromSender } from "./user-keys.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-user-keys-"));
  tempDirs.push(dir);
  return dir;
}

function sessionAuth(email: string, scopes: ("admin" | "client")[] = ["client"], id = "sess-1"): RequestAuth {
  return {
    kind: "session",
    via: "cookie",
    scopes,
    session: {
      id,
      tokenHash: `hash-${id}`,
      email,
      scopes,
      label: email,
      createdAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
      expiresAt: 1_800_000_000_000,
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("UserKeyStore & owner isolation", () => {
  it("maps authenticated sessions to normalized per-person keys and keeps loopback null", () => {
    expect(userKeyOwner({ kind: "loopback", scopes: ["admin"] })).toBeNull();
    expect(userKeyOwner(sessionAuth("Alice@Example.com ", ["admin"], "s1"))).toBe("email:alice@example.com");
    expect(userKeyOwner(sessionAuth("alice@example.com", ["client"], "s2"))).toBe("email:alice@example.com");
    expect(userKeyOwnerFromSender({ id: "email:alice@example.com" })).toBe("email:alice@example.com");
    expect(userKeyOwnerFromSender({ id: "custom-non-user" })).toBeNull();
  });

  it("resolves hashed personKey sender ids back to the stored personal key owner without accepting spoofed hashes", () => {
    const store = new UserKeyStore(makeTempDir());
    store.update("email:alice@example.com", { keys: { gemini: "AIza-alice-hashed" } });
    store.update("session:pair-1", { keys: { openai: "sk-pair-hashed" } });

    const aliceHash = personKey({ id: "sess-1", email: "Alice@Example.com" });
    const pairHash = personKey({ id: "pair-1" });
    expect(aliceHash).toMatch(/^p_/);
    expect(store.ownerForSender({ id: aliceHash })).toBe("email:alice@example.com");
    expect(store.turnOverrides(store.ownerForSender({ id: aliceHash }), "geminiApi")).toEqual({
      apiKeyOverride: "AIza-alice-hashed",
    });
    expect(store.ownerForSender({ id: pairHash })).toBe("session:pair-1");
    expect(store.ownerForSender({ id: "p_wrong_hash" })).toBeNull();
    expect(store.ownerForSender({ id: "email:alice@example.com" })).toBe("email:alice@example.com");
  });

  it("isolates personal keys, redacts secrets in statusFor, persists across reloads, and clears per user", async () => {
    const dir = makeTempDir();
    let persists = 0;
    const store = new UserKeyStore(dir, { onPersist: () => { persists += 1; } });

    const alice = sessionAuth("alice@example.com", ["client"], "s-alice");
    const bob = sessionAuth("bob@example.com", ["client"], "s-bob");
    const aliceOwner = userKeyOwner(alice)!;
    const bobOwner = userKeyOwner(bob)!;

    store.update(aliceOwner, {
      keys: { gemini: "AIza-alice-secret-1", openaiCompat: "sk-compat-alice" },
      openaiCompatUrl: "https://api.groq.com/openai/v1/",
    });
    store.update(bobOwner, {
      keys: { gemini: "AIza-bob-secret-2" },
    });

    expect(persists).toBe(2);

    const aliceStatus = store.statusFor(alice);
    const bobStatus = store.statusFor(bob);
    const aliceSerialized = JSON.stringify(aliceStatus);
    expect(aliceSerialized).not.toContain("AIza-alice-secret-1");
    expect(aliceSerialized).not.toContain("sk-compat-alice");
    expect(aliceSerialized).not.toContain("AIza-bob-secret-2");

    expect(aliceStatus.personal && aliceStatus.keys.gemini.configured).toBe(true);
    expect(aliceStatus.personal && aliceStatus.keys.openaiCompat.configured).toBe(true);
    expect(aliceStatus.personal && aliceStatus.openaiCompatUrl).toBe("https://api.groq.com/openai/v1");

    expect(bobStatus.personal && bobStatus.keys.gemini.configured).toBe(true);
    expect(bobStatus.personal && bobStatus.keys.openaiCompat.configured).toBe(false);
    expect(bobStatus.personal && bobStatus.openaiCompatUrl).toBe("");

    expect(store.turnOverrides(aliceOwner, "geminiApi")).toEqual({ apiKeyOverride: "AIza-alice-secret-1" });
    expect(store.turnOverrides(bobOwner, "geminiApi")).toEqual({ apiKeyOverride: "AIza-bob-secret-2" });
    expect(store.turnOverrides("email:carol@example.com", "geminiApi")).toEqual({});
    expect(store.turnOverrides(aliceOwner, "openaiCompat")).toEqual({
      apiKeyOverride: "sk-compat-alice",
      apiUrlOverride: "https://api.groq.com/openai/v1",
    });

    const instances = [
      { instanceId: "geminiApi", driverKind: "openai-compat", snapshot: { state: "unavailable", reason: "missing key" } },
      { instanceId: "openai", driverKind: "openai-compat", snapshot: { state: "unavailable", reason: "missing key" } },
    ];
    const aliceProjected = store.projectInstances(aliceOwner, instances);
    const bobProjected = store.projectInstances(bobOwner, instances);
    const carolProjected = store.projectInstances("email:carol@example.com", instances);
    expect(aliceProjected[0].snapshot).toEqual({ state: "available", authenticated: true, version: null });
    expect(aliceProjected[1].snapshot).toEqual({ state: "unavailable", reason: "missing key" });
    expect(bobProjected[0].snapshot).toEqual({ state: "available", authenticated: true, version: null });
    expect(carolProjected[0].snapshot).toEqual({ state: "unavailable", reason: "missing key" });

    // Cached live model catalogs remain isolated per owner and invalidate when the key changes.
    await store.refreshCatalogs(aliceOwner, async ({ provider, key }) => (
      provider === "gemini" && key === "AIza-alice-secret-1"
        ? { default: "gemini-3.5-flash", options: [{ id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" }] }
        : null
    ));
    expect((store.projectInstances(aliceOwner, instances)[0] as { models?: unknown }).models).toEqual({
      default: "gemini-3.5-flash",
      options: [{ id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" }],
    });
    expect((store.projectInstances(bobOwner, instances)[0] as { models?: unknown }).models).toBeUndefined();

    // Refreshing also covers anthropic, xai, mistral, cerebras, groq, and meta when a personal key is saved.
    const extraStore = new UserKeyStore(makeTempDir());
    extraStore.update(aliceOwner, { keys: { anthropic: "sk-ant-alice", xai: "xai-alice", mistral: "mis-alice", cerebras: "cer-alice", groq: "gsk-alice", meta: "meta-alice" } });
    await extraStore.refreshCatalogs(aliceOwner, async ({ provider }) => ({
      default: `${provider}-live-default`,
      options: [{ id: `${provider}-live-default`, label: `${provider} Live` }],
    }));
    const expanded = extraStore.projectInstances(aliceOwner, [
      { instanceId: "claudeApi", driverKind: "claudeAgent", snapshot: { state: "unavailable" } },
      { instanceId: "xaiApi", driverKind: "grok", snapshot: { state: "unavailable" } },
      { instanceId: "mistral", driverKind: "mistral", snapshot: { state: "unavailable" } },
      { instanceId: "cerebras", driverKind: "cerebras", snapshot: { state: "unavailable" } },
      { instanceId: "groq", driverKind: "groq", snapshot: { state: "unavailable" } },
      { instanceId: "meta", driverKind: "meta", snapshot: { state: "unavailable" } },
    ]) as Array<{ instanceId: string; models?: { default: string } }>;
    expect(expanded.map((row) => [row.instanceId, row.models?.default])).toEqual([
      ["claudeApi", "anthropic-live-default"],
      ["xaiApi", "xai-live-default"],
      ["mistral", "mistral-live-default"],
      ["cerebras", "cerebras-live-default"],
      ["groq", "groq-live-default"],
      ["meta", "meta-live-default"],
    ]);

    // Per-user bot model choices persist cleanly and never expose unconfigured providers to another user.
    const modelStore = new UserKeyStore(makeTempDir());
    const catalogInstances = [
      { instanceId: "geminiApi", driverKind: "openai-compat", models: { default: "gemini-3.5-flash", options: [] }, snapshot: { state: "unavailable" } },
      { instanceId: "openai", driverKind: "openai-compat", models: { default: "gpt-5", options: [] }, snapshot: { state: "unavailable" } },
    ];
    expect(modelStore.resolveBotModel("email:empty@gmail.com", "fig", catalogInstances)).toEqual({ instanceId: "", model: "" });
    modelStore.update("email:bob@gmail.com", { keys: { openai: "sk-bob-openai" } });
    expect(modelStore.resolveBotModel("email:bob@gmail.com", "fig", catalogInstances)).toEqual({ instanceId: "openai", model: "gpt-5" });
    modelStore.setBotModel("email:bob@gmail.com", "fig", { instanceId: "openai", model: "gpt-5-mini" });
    const reloadedModels = new UserKeyStore(modelStore.filePath.replace(/[\\/]user-keys\.json$/, ""));
    expect(reloadedModels.botModelFor("email:bob@gmail.com", "fig")).toEqual({ instanceId: "openai", model: "gpt-5-mini" });

    // Reload from disk verifies durability.
    const reloaded = new UserKeyStore(dir);
    expect(reloaded.keyFor(aliceOwner, "gemini")).toBe("AIza-alice-secret-1");
    expect(reloaded.keyFor(bobOwner, "gemini")).toBe("AIza-bob-secret-2");
    expect(JSON.parse(readFileSync(join(dir, "user-keys.json"), "utf8")).users[aliceOwner].keys.gemini).toBe("AIza-alice-secret-1");

    // Clearing Alice's Gemini key leaves Bob's intact.
    reloaded.update(aliceOwner, { keys: { gemini: "" } });
    expect(reloaded.keyFor(aliceOwner, "gemini")).toBeUndefined();
    expect(reloaded.keyFor(bobOwner, "gemini")).toBe("AIza-bob-secret-2");
  });

  it("rejects whitespace keys and non-https non-loopback openaiCompatUrl values", () => {
    const dir = makeTempDir();
    const store = new UserKeyStore(dir);
    expect(() => store.update("email:a@b.com", { keys: { openai: "sk-bad key" } })).toThrow(/spaces/);
    expect(() => store.update("email:a@b.com", { openaiCompatUrl: "http://example.com/v1" })).toThrow(/https/);
    expect(() => store.update("email:a@b.com", { openaiCompatUrl: "http://127.0.0.1:11434/v1" })).not.toThrow();
  });
});

describe("user-keys HTTP routes & scope", () => {
  it("allows authenticated clients on /api/user-keys and /api/user-keys/test", async () => {
    expect(requiredScope("GET", "/api/user-keys")).toBe("client");
    expect(requiredScope("PUT", "/api/user-keys")).toBe("client");
    expect(requiredScope("POST", "/api/user-keys/test")).toBe("client");

    const dir = makeTempDir();
    const userKeys = new UserKeyStore(dir);
    const handler = createUserKeyRoutes({
      userKeys,
      describePersonalInstances: async () => [
        { instanceId: "geminiApi", driverKind: "openai-compat", displayName: "Google Gemini", access: "api", snapshot: { state: "unavailable", reason: "missing" } },
        { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude Code", access: "cli", snapshot: { state: "available" } },
      ],
    });

    const call = async (method: string, path: string, auth: RequestAuth, body?: unknown) => {
      let statusCode = 0;
      let jsonBody: unknown = null;
      const result = await handler({
        req: { headers: {} } as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL(`http://localhost${path}`),
        path,
        method,
        auth,
        json: (_res, status, payload) => {
          statusCode = status;
          jsonBody = payload;
        },
        readBody: async () => body,
      } as Parameters<typeof handler>[0]);
      if (result === PASS) return { status: 404, body: null };
      return { status: statusCode, body: jsonBody };
    };

    const loopbackGet = await call("GET", "/api/user-keys", { kind: "loopback", scopes: ["admin"] });
    expect(loopbackGet).toEqual({ status: 200, body: { personal: false } });

    const loopbackPut = await call("PUT", "/api/user-keys", { kind: "loopback", scopes: ["admin"] }, { keys: { openai: "sk-1" } });
    expect(loopbackPut.status).toBe(400);

    const alice = sessionAuth("alice@example.com", ["client"], "s-a");
    const bob = sessionAuth("bob@example.com", ["client"], "s-b");

    const savedAlice = await call("PUT", "/api/user-keys", alice, { keys: { gemini: "AIza-alice" } });
    expect(savedAlice.status).toBe(200);
    expect((savedAlice.body as { keys: { gemini: { configured: boolean } } }).keys.gemini.configured).toBe(true);
    expect((savedAlice.body as { instances: Array<{ instanceId: string; snapshot: { state: string } }> }).instances).toEqual([
      expect.objectContaining({ instanceId: "geminiApi", snapshot: { state: "available", authenticated: true, version: null } }),
    ]);

    const bobStatus = await call("GET", "/api/user-keys", bob);
    expect(bobStatus.status).toBe(200);
    expect((bobStatus.body as { keys: { gemini: { configured: boolean } } }).keys.gemini.configured).toBe(false);
    expect((bobStatus.body as { instances: Array<{ instanceId: string; snapshot: { state: string } }> }).instances).toEqual([
      expect.objectContaining({ instanceId: "geminiApi", snapshot: { state: "unavailable", reason: "missing" } }),
    ]);

    const bobTestNoKey = await call("POST", "/api/user-keys/test", bob, { provider: "gemini" });
    expect(bobTestNoKey.status).toBe(400);
  });

  it("lets any Google user sign in even with an empty email allow-list", async () => {
    const dir = makeTempDir();
    const supabaseClient = {
      auth: {
        getUser: async (jwt: string) =>
          jwt === "google-jwt"
            ? { data: { user: { id: "g-123", email: "anyone@gmail.com" } }, error: null }
            : { data: { user: null }, error: { message: "bad", status: 401 } },
      },
    } as unknown as SupabaseClient;
    const emailSignIn = createEmailSignIn({
      allow: { admins: [], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role" },
      supabaseClient,
    });
    const sessions = new SessionRegistry({
      file: join(dir, "sessions.json"),
      emailScopesSnapshot: () => (email) => email === "anyone@gmail.com" ? ["client"] : null,
    });
    const handler = createAccountAuthHandler({
      cloudHome: false,
      cloudPersonalRefusal: "personal",
      emailSignIn,
      passwordSignIn: { enabled: () => false, verify: () => ({ ok: false, status: 404, error: "off" }) },
      sessions,
      sessionCookie: "omb_session_1",
      environmentBase: () => ({ environmentId: "env-1", desktopManaged: false, sharedComputers: false }),
      json: (res, status, payload) => {
        (res as { statusCode: number; body?: unknown }).statusCode = status;
        (res as { statusCode: number; body?: unknown }).body = payload;
      },
      readBody: async () => ({ accessToken: "google-jwt", label: "Chrome" }),
    });
    const res = { setHeader: () => {}, statusCode: 0, body: null as unknown } as unknown as ServerResponse & { statusCode: number; body: unknown };
    const handled = await handler({
      req: { headers: { "content-type": "application/json" } } as IncomingMessage,
      res,
      method: "POST",
      path: "/api/auth/email/verify",
    });
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect((res.body as { session: { email: string; scopes: string[] } }).session).toMatchObject({
      email: "anyone@gmail.com",
      scopes: ["client"],
    });
  });
});

describe("createOpenAIChatRuntime per-turn apiKeyOverride", () => {
  it("routes each user's turn through their own personal API key when workspace key is unset", async () => {
    const authHeaders: string[] = [];
    const server = createServer((req, res) => {
      authHeaders.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const runtime = createOpenAIChatRuntime({
        input: {
          instanceId: "geminiApi",
          displayName: "Google Gemini",
          enabled: true,
          config: {},
          environment: {},
        },
        driverKind: "openai-compat",
        apiKey: "",
        apiUrl: `http://127.0.0.1:${port}/v1`,
        timeoutMs: 10_000,
        tools: false,
        models: () => ({ default: "gemini-2.5-flash", options: [{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" }] }),
        requestBody: (model, messages, stream) => ({ model, messages, stream }),
        httpErrorLabel: "Google Gemini",
        missingKeyError: "Add a Gemini key",
        unavailableReason: "Add a Gemini key",
        nativeLog: {
          source: "gemini",
          outgoing: () => ({}),
          incoming: () => ({}),
        },
      });

      const completed = new Promise<boolean>((resolve) => {
        const unsub = runtime.adapter.onEvent((event) => {
          if (event.threadId === "t-alice" && event.type === "turn.completed") {
            unsub();
            resolve(event.ok);
          }
        });
      });

      await runtime.adapter.sendTurn({
        threadId: "t-alice",
        text: "hello",
        apiKeyOverride: "alice-personal-key",
      });
      expect(await completed).toBe(true);

      const completedBob = new Promise<boolean>((resolve) => {
        const unsub = runtime.adapter.onEvent((event) => {
          if (event.threadId === "t-bob" && event.type === "turn.completed") {
            unsub();
            resolve(event.ok);
          }
        });
      });
      await runtime.adapter.sendTurn({
        threadId: "t-bob",
        text: "hello bob",
        apiKeyOverride: "bob-personal-key",
      });
      expect(await completedBob).toBe(true);

      await expect(runtime.adapter.sendTurn({ threadId: "t-carol", text: "no key" })).rejects.toThrow(/Add a Gemini key/);
      expect(authHeaders).toEqual(["Bearer alice-personal-key", "Bearer bob-personal-key"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("per-user profile isolation & Google-only auth", () => {
  it("stores independent profiles per signed-in user including client sessions and persists avatar bytes", async () => {
    const dir = makeTempDir();
    const store = new UserKeyStore(dir);
    const alice = sessionAuth("alice@gmail.com", ["admin", "client"], "s-alice");
    const bob = sessionAuth("bob@gmail.com", ["client"], "s-bob");

    expect(requiredScope("GET", "/api/profile")).toBe("client");
    expect(requiredScope("PUT", "/api/profile")).toBe("client");

    const avatarFile = "123e4567-e89b-42d3-a456-426614174000.webp";
    const avatarBytes = Buffer.from("webp-avatar-bytes");
    store.updateProfile("email:bob@gmail.com", {
      name: "Bob",
      email: "bob@gmail.com",
      aboutMe: "Prefers concise summaries",
      avatarUrl: `/api/attachments/${avatarFile}`,
    }, (name) => name === avatarFile ? { bytes: avatarBytes, mime: "image/webp" } : null);

    expect(store.profileFor(alice)).toEqual({ name: "", email: "alice@gmail.com", aboutMe: "" });
    expect(store.profileFor(bob)).toEqual({
      name: "Bob",
      email: "bob@gmail.com",
      aboutMe: "Prefers concise summaries",
      avatarUrl: `/api/attachments/${avatarFile}`,
    });

    const reloaded = new UserKeyStore(dir);
    expect(reloaded.readAvatarAttachment(avatarFile)?.bytes.equals(avatarBytes)).toBe(true);

    const handler = createProfileRoutes({
      cfg: { profile: { name: "Shared Admin", email: "admin@example.com" } },
      userKeys: reloaded,
      personalChatsEnabled: true,
      configStatus: () => ({}),
      broadcast: () => {},
    });
    const bobRes = { statusCode: 0, body: null as unknown } as unknown as ServerResponse & { statusCode: number; body: unknown };
    await handler({
      req: {} as IncomingMessage,
      res: bobRes,
      url: new URL("http://localhost/api/profile"),
      path: "/api/profile",
      method: "PUT",
      auth: bob,
      json: (res, status, payload) => {
        (res as { statusCode: number; body?: unknown }).statusCode = status;
        (res as { statusCode: number; body?: unknown }).body = payload;
      },
      readBody: async () => ({ profile: { name: "Bob Updated", email: "bob@gmail.com" } }),
    });
    expect(bobRes.statusCode).toBe(200);
    expect((bobRes.body as { profile: { name: string } }).profile.name).toBe("Bob Updated");
    expect(reloaded.profileFor(alice).name).toBe("");
  });

  it("refuses password and email OTP sign-in when Google-only is enabled while keeping Google accessToken login", async () => {
    const dir = makeTempDir();
    const supabaseClient = {
      auth: {
        getUser: async (jwt: string) =>
          jwt === "google-jwt"
            ? { data: { user: { id: "g-1", email: "user@gmail.com" } }, error: null }
            : { data: { user: null }, error: { message: "bad", status: 401 } },
      },
    } as unknown as SupabaseClient;
    const emailSignIn = createEmailSignIn({
      allow: { admins: ["user@gmail.com"], members: [] },
      env: { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role" },
      supabaseClient,
    });
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    const invoke = async (path: string, body: unknown) => {
      const handler = createAccountAuthHandler({
        cloudHome: false,
        cloudPersonalRefusal: "personal",
        emailSignIn,
        passwordSignIn: { enabled: () => true, verify: () => ({ ok: true, scopes: ["admin", "client"] }) },
        googleOnly: true,
        sessions,
        sessionCookie: "omb_session_1",
        environmentBase: () => ({ environmentId: "env-1", desktopManaged: false, sharedComputers: false }),
        json: (res, status, payload) => {
          (res as { statusCode: number; body?: unknown }).statusCode = status;
          (res as { statusCode: number; body?: unknown }).body = payload;
        },
        readBody: async () => body,
      });
      const res = { setHeader: () => {}, statusCode: 0, body: null as unknown } as unknown as ServerResponse & { statusCode: number; body: unknown };
      await handler({ req: { headers: { "content-type": "application/json" } } as IncomingMessage, res, method: "POST", path });
      return res;
    };

    expect((await invoke("/api/auth/password", { password: "secret" })).statusCode).toBe(403);
    expect((await invoke("/api/auth/email/start", { email: "user@gmail.com" })).statusCode).toBe(403);
    expect((await invoke("/api/auth/email/verify", { email: "user@gmail.com", code: "123456" })).statusCode).toBe(403);
    expect((await invoke("/api/auth/email/verify", { accessToken: "google-jwt" })).statusCode).toBe(200);
  });
});
