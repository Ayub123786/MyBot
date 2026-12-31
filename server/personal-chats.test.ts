import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VisibleSet } from "./bot-visibility.ts";
import { createDealRoutes } from "./routes/deals.ts";
import { createBotCreateRoutes } from "./routes/bots-create.ts";
import type { BotRecord, Store } from "./store.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createThreadRoutes } from "./routes/threads.ts";
import { createTaskRoutes } from "./routes/tasks.ts";
import {
  canAccessDeal,
  ownPersonalTask,
  personalAudiencesFor,
  personalPersonKey,
  personalRoomModel,
  personalRoomOwner,
  personalSseFrame,
  personalThreadOwner,
  personalTurnModel,
  resolvePersonalBotDefaults,
  resolvePersonalThreadSend,
} from "./personal-chats.ts";
import { UserKeyStore } from "./user-keys.ts";
import type { RequestAuth } from "./request-auth.ts";
import { ThreadStarters } from "./thread-starters.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-personal-chats-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sessionAuth(email: string, scopes: ("admin" | "client")[] = ["client"], id = `sess-${email}`): RequestAuth {
  return {
    kind: "session",
    via: "cookie",
    scopes,
    session: { id, tokenHash: "h", label: "Chrome", email, scopes, createdAt: 1, lastSeenAt: 1, expiresAt: 9999999999999 },
  };
}

describe("personal multi-user chat isolation", () => {
  it("hides User A's Fig DM history from User B and routes User B into a separate private thread", () => {
    const dir = makeTempDir();
    const starters = new ThreadStarters(join(dir, "thread-starters.json"));
    const alice = sessionAuth("alice@gmail.com", ["admin", "client"]);
    const bob = sessionAuth("bob@gmail.com", ["client"]);
    const aliceKey = personalPersonKey(alice)!;
    const bobKey = personalPersonKey(bob)!;

    const aliceMessages = [
      { id: "m1", role: "user", text: "Hello Alice secret", sender: { name: "alice@gmail.com", id: aliceKey } },
      { id: "m2", role: "bot", text: "I am working, Alice!" },
    ];
    let createdCounter = 0;
    const fig = { id: "fig", threadId: "fig-main", tasks: [] as Array<{ threadId: string; createdAt: number }> };
    const deps = {
      starters,
      messagesFor: (id: string) => (id === "fig-main" ? aliceMessages : []),
      groupByThread: (id: string) => (id === "room-alice" ? { id: "room-alice" } : id === "room-shared" ? { id: "room-shared" } : undefined),
      nobodyKey: "p_0000000000000000000000",
    };

    // Even without an entry in thread-starters.json, fig-main resolves to Alice from her user message sender.id.
    expect(personalThreadOwner("fig-main", deps)).toBe(aliceKey);

    // Bob's VisibleSet cannot see Alice's fig-main thread or Alice-created groups, and hides orphan test rooms.
    starters.set("room-alice-thread", aliceKey);
    const bobAudiences = personalAudiencesFor({ kind: "member", email: "bob@gmail.com" }, {
      ...deps,
      groupByThread: (id: string) => (id === "room-alice-thread" ? { id: "room-alice" } : undefined),
    });
    const bobVisible = new VisibleSet(
      [{ id: "fig", threadId: "fig-main", tasks: [] }],
      [
        { id: "room-alice", threadId: "room-alice-thread", memberIds: ["fig"] },
        { id: "test-stranded-room", threadId: "test-stranded-room-thread", memberIds: ["test-bot-a"] },
      ],
      { kind: "member", email: "bob@gmail.com" },
      undefined,
      bobAudiences,
    );
    expect(bobVisible.thread("fig-main")).toBe(false);
    expect(bobVisible.group("room-alice")).toBe(false);
    expect(bobVisible.group("test-stranded-room")).toBe(false);

    // If Bob sends to Fig's default threadId before switching, he gets his own task instead of leaking into Alice's.
    const resolvedBob = resolvePersonalThreadSend(bob, fig, "fig-main", {
      ...deps,
      enabled: true,
      createTask: () => {
        createdCounter += 1;
        const task = { threadId: `bob-fig-${createdCounter}`, createdAt: Date.now() };
        fig.tasks.push(task);
        return task;
      },
    });
    expect(resolvedBob).toEqual({ ok: true, threadId: "bob-fig-1" });
    expect(starters.get("bob-fig-1")).toBe(bobKey);
    expect(ownPersonalTask(fig.tasks, bobKey, (id) => personalThreadOwner(id, deps)).latest?.threadId).toBe("bob-fig-1");
    expect(ownPersonalTask(fig.tasks, aliceKey, (id) => personalThreadOwner(id, deps)).tasks).toEqual([]);

    // Direct targetting of someone else's explicit task thread is refused.
    expect(resolvePersonalThreadSend(alice, fig, "bob-fig-1", {
      ...deps,
      enabled: true,
      createTask: () => null,
    })).toEqual({ ok: false, status: 403, error: "You can only message your own conversations." });
  });

  it("isolates GET /api/bots and POST /api/bots/:id/tasks across two signed-in Google accounts", async () => {
    const dir = makeTempDir();
    const starters = new ThreadStarters(join(dir, "thread-starters.json"));
    const alice = sessionAuth("alice@gmail.com", ["admin", "client"]);
    const bob = sessionAuth("bob@gmail.com", ["client"]);
    const aliceKey = personalPersonKey(alice)!;

    const figBot = {
      id: "fig",
      name: "Fig",
      threadId: "fig-main",
      modelSelection: { instanceId: "geminiApi", model: "gemini-3.5-flash" },
      tasks: [{ threadId: "fig-main", title: "Main", createdAt: 1 }],
    };
    const threads = new Map<string, Array<{ id: string; role: string; kind: string; text: string; sender?: { name: string; id: string } }>>([
      ["fig-main", [
        { id: "m1", role: "user", kind: "text", text: "Secret deal note", sender: { name: "alice@gmail.com", id: aliceKey } },
        { id: "m2", role: "bot", kind: "text", text: "Acknowledged, Alice." },
      ]],
    ]);
    starters.set("fig-main", aliceKey);
    let seq = 0;
    const store = {
      bots: [figBot],
      groups: [],
      sections: [],
      activeLeaf: () => null,
      activePath: () => [],
      bot: (id: string) => (id === "fig" ? figBot : undefined),
      botByThread: (tid: string) => (tid === "fig-main" || figBot.tasks.some((t) => t.threadId === tid) ? figBot : undefined),
      groupByThread: () => undefined,
      groupTaskByThread: () => undefined,
      messagesFor: (tid: string) => threads.get(tid) ?? [],
      onChange: () => () => {},
      taskByThread: (bid: string, tid: string) => (bid === "fig" ? figBot.tasks.find((t) => t.threadId === tid) : undefined),
      tasks: (bid: string) => (bid === "fig" ? figBot.tasks : []),
      project: () => undefined,
      projectBotForTask: () => undefined,
      patchTask: () => undefined,
      patchProject: () => undefined,
      switchTaskModel: () => undefined,
      switchTask: () => { figBot.threadId = "mutated"; return figBot; },
      retitleTask: () => undefined,
      reorderProjects: () => false,
      refreshTaskPermissions: () => undefined,
      messagesTail: () => [],
      deleteTasks: () => undefined,
      deleteProject: () => false,
      createTask: (bid: string, title?: string, makeActive = true) => {
        if (bid !== "fig") return null;
        seq += 1;
        const task = { threadId: `personal-${seq}`, title: title ?? "New thread", createdAt: Date.now() };
        figBot.tasks.push(task);
        threads.set(task.threadId, []);
        if (makeActive) figBot.threadId = task.threadId;
        return task;
      },
      createProject: () => undefined,
    };

    const pDeps = {
      starters,
      messagesFor: (id: string) => store.messagesFor(id),
      groupByThread: () => store.groupByThread(),
      nobodyKey: "p_nobody0000000000000000",
    };
    const viewerOf = (auth: RequestAuth) => ({ kind: "member" as const, email: auth.kind === "session" ? auth.session.email : undefined });
    const visibleOf = (viewer: ReturnType<typeof viewerOf>) =>
      new VisibleSet(store.bots, store.groups, viewer, undefined, personalAudiencesFor(viewer, pDeps));

    const routes = [
      createThreadRoutes({
        store: store as never,
        coordinator: { job: () => undefined } as never,
        groupThreadIsWorking: () => false,
        cfg: { profile: {} } as never,
        sessions: {} as never,
        groupUsageReader: { refresh: () => {} },
        hostedWorkspace: false,
        sessionCookie: "c",
        loopback: { trust: "loopback" as never, localBrowsers: true },
        lendingEnabled: () => false,
        workspaceAccess: () => null,
        desktopMutationToken: () => undefined,
        companionMutationToken: () => undefined,
        cliOwnerToken: () => undefined,
        defaultPage: 50,
        pageSize: (raw) => (raw ? Number(raw) : undefined),
        messagePage: (threadId) => ({ messages: store.messagesFor(threadId) as never, hasMore: false, activeLeafId: store.activeLeaf() }),
        messageWindow: () => null,
        publicBotQueuedMessages: () => ({}),
        publicGroupState: (g) => g as never,
        wireBot: (b) => b as never,
        botComputerControlSnapshot: () => ({ held: false, helpReason: null }) as never,
        messageFileRootsForThread: () => [],
        viewerFor: viewerOf,
        visibleTo: visibleOf,
        personalViewer: (auth) => personalPersonKey(auth),
        personalThreadOwner: (threadId) => personalThreadOwner(threadId, pDeps),
      }),
      createTaskRoutes({
        store: store as never,
        cloudHome: false,
        personalChatsEnabled: true,
        desktopManaged: false,
        hostedWorkspace: false,
        hostedFullAccessRefusal: "refused",
        hostedModels: null,
        routines: () => ({ isActiveThread: () => false }),
        coordinator: { cancelDirect: () => {} },
        handoffs: { forget: () => {} },
        skillReview: { dropThread: () => {} },
        threadStarters: starters,
        phoneSecretSubmissions: { hasBot: () => false, hasThread: () => false },
        titleRegenerations: new Set(),
        directTurnGenerationByThread: new Map(),
        actorKey: (auth) => personalPersonKey(auth)!,
        cloudOwnerSession: () => false,
        cloudThreadRefusal: () => null,
        sharedWorkspaceFullAccessEnabled: () => false,
        supportsApprovalMode: () => true,
        threadBusy: () => false,
        publicBot: (b) => b as never,
        wireBot: (b) => b as never,
        wireTask: (t) => t as never,
        pageSize: (raw) => (raw ? Number(raw) : undefined),
        messagePage: (threadId) => ({ messages: store.messagesFor(threadId) as never, hasMore: false, activeLeafId: store.activeLeaf() }),
        checkedModelSelection: () => ({ ok: true, selection: { instanceId: "geminiApi", model: "gemini-3.5-flash" } }),
        checkedTaskModelSwitch: () => ({ ok: true }),
        threadTitleGate: () => ({ ok: false, refusal: "no" }),
        generateThreadTitle: async () => null,
        settleDirectFollowup: () => {},
        clearTurnDigestState: () => {},
        revokeInternalCapabilitiesForThread: () => {},
        stagedSkillCleanupsForThread: () => [],
        rejectDeletedThreadSkillStages: () => {},
      }),
    ];

    const call = async (method: string, path: string, auth: RequestAuth, body?: unknown) => {
      let status = 404;
      let payload: unknown = { error: "not found" };
      const url = new URL(`http://127.0.0.1${path}`);
      const ctx = {
        req: { headers: { "content-type": "application/json" } } as never,
        res: { setHeader() {} } as never,
        url,
        path: url.pathname,
        method,
        auth,
        json: (_r: unknown, s: number, p: unknown) => { status = s; payload = p; },
        readBody: async () => body ?? {},
      };
      await dispatchRoutes(routes, ctx as never);
      return { status, body: payload };
    };

    // Bob does NOT see Alice's messages on Fig.
    const bobInitial = await call("GET", "/api/bots", bob);
    expect(bobInitial.status).toBe(200);
    const bobFig = (bobInitial.body as { bots: Array<{ id: string; messages: unknown[]; tasks: unknown[] }> }).bots.find((b) => b.id === "fig")!;
    expect(bobFig.messages).toEqual([]);
    expect(bobFig.tasks).toEqual([]);

    // Alice DOES see her own messages on Fig.
    const aliceInitial = await call("GET", "/api/bots", alice);
    const aliceFig = (aliceInitial.body as { bots: Array<{ id: string; messages: Array<{ text?: string }> }> }).bots.find((b) => b.id === "fig")!;
    expect(aliceFig.messages.map((m) => m.text)).toEqual(["Secret deal note", "Acknowledged, Alice."]);

    // Bob opens his own task thread: Alice's main threadId is untouched and Bob gets his own private thread.
    const bobCreated = await call("POST", "/api/bots/fig/tasks", bob, {});
    expect(bobCreated.status).toBe(201);
    const bobTaskId = (bobCreated.body as { task: { threadId: string; private?: boolean } }).task.threadId;
    expect((bobCreated.body as { task: { private?: boolean } }).task.private).toBe(true);
    expect(figBot.threadId).toBe("fig-main");
    expect(aliceFig.messages.length).toBe(2);

    // Bob's subsequent GET /api/bots points his Fig directly to his own empty thread.
    const bobAfter = await call("GET", "/api/bots", bob);
    const bobFigAfter = (bobAfter.body as { bots: Array<{ id: string; threadId: string; messages: unknown[]; tasks: Array<{ threadId: string }> }> }).bots.find((b) => b.id === "fig")!;
    expect(bobFigAfter.threadId).toBe(bobTaskId);
    expect(bobFigAfter.messages).toEqual([]);
    expect(bobFigAfter.tasks.map((t) => t.threadId)).toEqual([bobTaskId]);
  });

  it("isolates deals per signed-in user while preserving built-in sample deal visibility", () => {
    expect(canAccessDeal({ id: "acme", owner: "email:alice@gmail.com" }, "email:bob@gmail.com", false, true)).toBe(false);
    expect(canAccessDeal({ id: "acme", owner: "email:alice@gmail.com" }, "email:bob@gmail.com", true, true)).toBe(false);
    expect(canAccessDeal({ id: "acme", owner: "email:alice@gmail.com" }, "email:alice@gmail.com", false, true)).toBe(true);
    expect(canAccessDeal({ id: "demo-apexflow-ai" }, "email:bob@gmail.com", false, true)).toBe(true);
    expect(canAccessDeal({ id: "legacy-private" }, "email:bob@gmail.com", false, true)).toBe(false);
    expect(createDealRoutes({ personalDeals: true })).toBeTypeOf("function");
  });

  it("never leaks Account A's Gemini 3.5 Flash-Lite model selection to Account B with no API keys", () => {
    const dir = makeTempDir();
    const starters = new ThreadStarters(join(dir, "thread-starters.json"));
    const userKeys = new UserKeyStore(dir);
    userKeys.update("email:alice@gmail.com", { keys: { gemini: "AIza-alice" } });
    userKeys.setBotModel("email:alice@gmail.com", "fig", { instanceId: "geminiApi", model: "gemini-3.5-flash-lite" });
    userKeys.update("email:bob@gmail.com", { keys: { openai: "sk-bob" } });

    const carol = sessionAuth("carol@gmail.com", ["client"]);
    const bob = sessionAuth("bob@gmail.com", ["client"]);
    const carolKey = personalPersonKey(carol)!;
    const bobKey = personalPersonKey(bob)!;
    starters.set("carol-fig-thread", carolKey);
    starters.set("bob-fig-thread", bobKey);

    const instances = [
      { instanceId: "geminiApi", driverKind: "openai-compat", models: { default: "gemini-3.5-flash", options: [] }, snapshot: { state: "unavailable" } },
      { instanceId: "openai", driverKind: "openai-compat", models: { default: "gpt-5", options: [] }, snapshot: { state: "unavailable" } },
    ];
    const sharedFallback = { instanceId: "geminiApi", model: "gemini-3.5-flash-lite" };
    const modelDeps = {
      enabled: true,
      ownerForSender: (sender?: { id?: string } | null) => userKeys.ownerForSender(sender),
      projectInstances: <T extends { instanceId: string; driverKind?: string; snapshot?: unknown; url?: string }>(owner: string | null, list: T[]) =>
        userKeys.projectInstances(owner, list),
      resolveBotModel: (owner: string | null, botId: string, list: typeof instances) =>
        userKeys.resolveBotModel(owner, botId, list),
      starters,
      messagesFor: () => [],
      nobodyKey: "p_nobody0000000000000000",
      instances: () => instances,
    };

    // Carol has no keys yet -> empty selection, never Alice's gemini-3.5-flash-lite.
    expect(personalTurnModel("fig", "carol-fig-thread", undefined, sharedFallback, modelDeps)).toEqual({ instanceId: "", model: "" });
    // Bob saved an OpenAI key -> defaults to OpenAI gpt-5 instead of Alice's gemini-3.5-flash-lite.
    expect(personalTurnModel("fig", "bob-fig-thread", undefined, sharedFallback, modelDeps)).toEqual({ instanceId: "openai", model: "gpt-5" });
  });

  it("isolates bot defaults and POST /api/bots creation when a user has no API key or has a personal key", async () => {
    const dir = makeTempDir();
    const userKeys = new UserKeyStore(dir);
    userKeys.update("email:alice@gmail.com", { keys: { gemini: "AIza-alice" } });
    const carol = sessionAuth("carol@gmail.com", ["admin", "client"]);
    const alice = sessionAuth("alice@gmail.com", ["admin", "client"]);

    const instances = [
      { instanceId: "geminiApi", driverKind: "openai-compat", models: { default: "gemini-3.5-flash-lite", options: [] }, snapshot: { state: "unavailable" } },
    ];
    const resolveForAuth = async (auth: RequestAuth) => {
      const owner = auth.kind === "session" && auth.session.email ? `email:${auth.session.email}` : null;
      return (botId: string) => userKeys.resolveBotModel(owner, botId, instances);
    };

    const sharedDefaults = { profile: { modelSelection: { instanceId: "geminiApi", model: "gemini-2.5-flash-lite" } }, memory: {}, skills: [], routines: [] };
    const carolDefaults = await resolvePersonalBotDefaults(true, carol, sharedDefaults, resolveForAuth, async () => ({ instanceId: "geminiApi", model: "gemini-2.5-flash-lite" }));
    expect(carolDefaults.defaults.profile.modelSelection).toBeUndefined();
    expect(carolDefaults.modelSelection).toEqual({ instanceId: "", model: "" });

    const aliceDefaults = await resolvePersonalBotDefaults(true, alice, sharedDefaults, resolveForAuth, async () => ({ instanceId: "geminiApi", model: "gemini-2.5-flash-lite" }));
    expect(aliceDefaults.defaults.profile.modelSelection).toBeUndefined();
    expect(aliceDefaults.modelSelection).toEqual({ instanceId: "geminiApi", model: "gemini-3.5-flash-lite" });

    const bots: BotRecord[] = [];
    const store = {
      bots,
      sections: [],
      bot: (id: string) => bots.find((b) => b.id === id),
      botByThread: () => undefined,
      groupByThread: () => undefined,
      createBot: (input: { name?: string; soul?: string; section?: string; modelSelection: { instanceId: string; model: string } }) => {
        const id = `bot-${bots.length + 1}`;
        const bot = {
          id, threadId: `thread-${bots.length + 1}`, name: input.name ?? id, title: "", description: "",
          soul: input.soul ?? "", color: "green" as const, section: input.section,
          modelSelection: input.modelSelection, createdAt: Date.now(),
        } as BotRecord;
        bots.push(bot);
        return bot;
      },
      patchBot: (id: string, patch: Record<string, unknown>) => {
        const bot = bots.find((b) => b.id === id);
        if (bot) Object.assign(bot, patch);
        return bot;
      },
      deleteBot: (id: string) => {
        const idx = bots.findIndex((b) => b.id === id);
        if (idx >= 0) bots.splice(idx, 1);
      },
      messagesFor: () => [],
      activeLeaf: () => null,
    } as unknown as Store;
    const routes = [createBotCreateRoutes({
      store,
      cfg: {},
      presetStore: { resolve: () => null },
      orgInstallStatuses: () => new Map(),
      hostedWorkspace: false,
      hostedFullAccessRefusal: "blocked",
      desktopManaged: false,
      maxWorkspaceBots: 20,
      cloudOwnerKey: null,
      personalChatsEnabled: true,
      hostedModels: undefined as never,
      cloudRoutineAuthors: null,
      routines: () => null,
      storedAvatarExists: () => true,
      defaultSelection: async () => ({ instanceId: "", model: "" }),
      resolvePersonalBotModel: async (auth, botId) => (await resolveForAuth(auth))(botId),
      setPersonalBotModel: (auth, botId, selection) => {
        if (auth.kind === "session" && auth.session.email) userKeys.setBotModel(`email:${auth.session.email}`, botId, selection);
      },
      checkedModelSelection: (raw, _current, requireAvailableModel) => {
        const val = raw as { instanceId?: string; model?: string };
        if (!val?.instanceId?.trim() || !val?.model?.trim()) return { ok: false, status: 400, error: "modelSelection.instanceId is required" };
        if (requireAvailableModel && val.instanceId !== "geminiApi") return { ok: false, status: 400, error: "unavailable" };
        return { ok: true, selection: { instanceId: val.instanceId, model: val.model } };
      },
      cloudOwnerSession: () => false,
      wireBot: (bot) => ({ id: bot.id, threadId: bot.threadId, name: bot.name, title: bot.title, description: bot.description, color: bot.color, avatarUrl: "", section: bot.section, modelSelection: bot.modelSelection, notifications: true, unread: false, createdAt: bot.createdAt }),
    })];

    const callCreate = async (auth: RequestAuth, body: unknown) => {
      let status = 0;
      let answer: unknown;
      const handled = await dispatchRoutes(routes, {
        req: { headers: {} } as never,
        res: {} as never,
        url: new URL("http://127.0.0.1/api/bots"),
        path: "/api/bots",
        method: "POST",
        auth,
        json: (_res, code, payload) => { status = code; answer = payload; return true; },
        readBody: async () => body,
      });
      expect(handled).toBe(true);
      return { status, body: answer as Record<string, unknown> };
    };

    const carolCreated = await callCreate(carol, { name: "Carol Bot", modelSelection: { instanceId: "", model: "" }, useDefaults: false });
    expect(carolCreated.status).toBe(201);
    expect((carolCreated.body.bot as { modelSelection: unknown }).modelSelection).toEqual({ instanceId: "", model: "" });

    const requiredEmpty = await callCreate(carol, { name: "Fail Bot", modelSelection: { instanceId: "", model: "" }, requireAvailableModel: true, useDefaults: false });
    expect(requiredEmpty.status).toBe(400);

    const aliceCreated = await callCreate(alice, { name: "Alice Bot", useDefaults: false });
    expect(aliceCreated.status).toBe(201);
    const aliceBot = aliceCreated.body.bot as { id: string; modelSelection: unknown };
    expect(aliceBot.modelSelection).toEqual({ instanceId: "geminiApi", model: "gemini-3.5-flash-lite" });
    expect(userKeys.botModelFor("email:alice@gmail.com", aliceBot.id)).toEqual({ instanceId: "geminiApi", model: "gemini-3.5-flash-lite" });
    expect(store.bot(aliceBot.id)?.modelSelection).toEqual({ instanceId: "", model: "" });
  });

  it("uses personal bot models in group rooms (Deal Room) and projects SSE bot updates per user", () => {
    const dir = makeTempDir();
    const starters = new ThreadStarters(join(dir, "thread-starters.json"));
    const userKeys = new UserKeyStore(dir);
    userKeys.update("email:alice@gmail.com", { keys: { gemini: "AIza-alice" } });
    userKeys.setBotModel("email:alice@gmail.com", "risk-officer", { instanceId: "geminiApi", model: "gemini-3.5-flash" });

    const alice = sessionAuth("alice@gmail.com", ["admin", "client"]);
    const aliceKey = personalPersonKey(alice)!;
    const bob = sessionAuth("bob@gmail.com", ["admin", "client"]);
    const bobKey = personalPersonKey(bob)!;
    starters.set("room-thread-1", aliceKey);
    starters.set("alice-dm", aliceKey);
    starters.set("bob-dm", bobKey);

    const instances = [
      { instanceId: "claude", driverKind: "claudeAgent", models: { default: "claude-sonnet-5", options: [] }, snapshot: { state: "unavailable" } },
      { instanceId: "geminiApi", driverKind: "openai-compat", models: { default: "gemini-3.5-flash-lite", options: [{ id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" }] }, snapshot: { state: "unavailable" } },
    ];
    const lookup = {
      enabled: true,
      ownerForSender: (sender?: { id?: string } | null) => userKeys.ownerForSender(sender),
      projectInstances: <T extends { instanceId: string; driverKind?: string; snapshot?: unknown; url?: string }>(owner: string | null, list: T[]) =>
        userKeys.projectInstances(owner, list),
      resolveBotModel: (owner: string | null, botId: string, list: typeof instances) =>
        userKeys.resolveBotModel(owner, botId, list),
      starters,
      messagesFor: (threadId: string) => threadId === "room-thread-1"
        ? [{ role: "user", kind: "text", text: "Assess risk", sender: { id: aliceKey } }]
        : [],
      nobodyKey: "p_nobody0000000000000000",
      instances: () => instances,
    };

    const rawClaude = { instanceId: "claude", model: "claude-sonnet-5" };
    expect(personalRoomOwner("room-thread-1", undefined, lookup)).toBe("email:alice@gmail.com");
    expect(personalRoomModel("risk-officer", "room-thread-1", rawClaude, lookup)).toEqual({ instanceId: "geminiApi", model: "gemini-3.5-flash" });

    // Even when store broadcasts a raw "claude" bot frame when Risk Officer goes busy/idle,
    // SSE projects Alice's gemini-3.5-flash and leaves Bob (no API key) with an empty model selection.
    const sseRaw = {
      kind: "bot",
      bot: {
        id: "risk-officer",
        threadId: "bob-dm",
        mainThreadId: "bob-dm",
        modelSelection: rawClaude,
        busy: true,
        tasks: [{ threadId: "alice-dm", createdAt: 10 }, { threadId: "bob-dm", createdAt: 20 }],
        messages: [{ id: "m1", role: "user", text: "Bob private message" }],
      },
    };
    const aliceSse = personalSseFrame(7, "stream1", sseRaw, "email:alice@gmail.com", lookup);
    expect(aliceSse).not.toBeNull();
    const aliceParsed = JSON.parse(aliceSse!.split("data: ")[1]!) as { bot: { modelSelection: unknown; threadId: string; tasks: Array<{ threadId: string }>; messages: unknown[] } };
    expect(aliceParsed.bot.modelSelection).toEqual({ instanceId: "geminiApi", model: "gemini-3.5-flash" });
    expect(aliceParsed.bot.threadId).toBe("alice-dm");
    expect(aliceParsed.bot.tasks.map((t) => t.threadId)).toEqual(["alice-dm"]);
    expect(aliceParsed.bot.messages).toEqual([]);

    const carolSse = personalSseFrame(8, "stream1", sseRaw, "email:carol@gmail.com", lookup);
    const carolParsed = JSON.parse(carolSse!.split("data: ")[1]!) as { bot: { modelSelection: unknown; tasks: unknown[]; messages: unknown[] } };
    expect(carolParsed.bot.modelSelection).toEqual({ instanceId: "", model: "" });
    expect(carolParsed.bot.tasks).toEqual([]);
    expect(carolParsed.bot.messages).toEqual([]);
  });
});
