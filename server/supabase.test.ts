import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createDatabaseRoutes,
  flushSupabaseSync,
  getSupabaseStatus,
  initSupabasePersistence,
  isSupabaseEnabled,
  queueSupabaseAuditSync,
  queueSupabaseBotsSync,
  queueSupabaseConfigSync,
  queueSupabaseDealDocSync,
  queueSupabaseDealSync,
  queueSupabaseEnvironmentIdSync,
  queueSupabaseMessageSync,
  queueSupabaseSessionSync,
  resetSupabaseForTest,
  SUPABASE_SCHEMA_SQL,
} from "./supabase.ts";

let dataDir: string;

function makeMockSupabase(seed: {
  bots?: Array<{ id: string; data: unknown }>;
  groups?: Array<{ id: string; data: unknown }>;
  messages?: Array<{ thread_id: string; id: string; at: number; role: string; kind: string; text: string | null; data: unknown }>;
  states?: Array<{ thread_id: string; active_leaf_id: string | null }>;
  deals?: Array<{ id: string; data: unknown; updated_at: string }>;
  dealDocs?: Array<{ deal_id: string; id: string; file_name: string; storage_path: string | null }>;
  auditLogs?: Array<Record<string, unknown>>;
} = {}) {
  const upserts: Array<{ table: string; rows: unknown }> = [];
  const uploads: Array<{ bucket: string; path: string; bytes: number }> = [];

  const tableRows: Record<string, unknown[]> = {
    mybot_bots: seed.bots ?? [],
    mybot_groups: seed.groups ?? [],
    mybot_messages: seed.messages ?? [],
    mybot_thread_state: seed.states ?? [],
    mybot_deals: seed.deals ?? [],
    mybot_deal_documents: seed.dealDocs ?? [],
    mybot_audit_logs: seed.auditLogs ?? [],
  };

  const client = {
    from(table: string) {
      const result = Promise.resolve({ data: tableRows[table] ?? [], error: null });
      let builder: unknown;
      builder = Object.assign(result, {
        select: () => builder,
        order: () => builder,
        limit: () => result,
        eq: () => builder,
        in: () => Promise.resolve({ data: null, error: null }),
        delete: () => builder,
        upsert(rows: unknown) {
          upserts.push({ table, rows });
          return Promise.resolve({ data: null, error: null });
        },
      });
      return builder;
    },
    storage: {
      async getBucket() {
        return { data: { id: "mybot-deal-documents" }, error: null };
      },
      async createBucket() {
        return { data: { name: "mybot-deal-documents" }, error: null };
      },
      from(bucket: string) {
        return {
          async upload(path: string, bytes: Buffer) {
            uploads.push({ bucket, path, bytes: bytes.length });
            return { data: { path }, error: null };
          },
          async download(path: string) {
            if (path.startsWith("_system/")) return { data: null, error: { message: "not found" } };
            return { data: new Blob(["pdf-bytes"]), error: null };
          },
        };
      },
    },
  } as unknown as SupabaseClient;

  return { client, upserts, uploads };
}

afterEach(() => {
  resetSupabaseForTest();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe("Supabase persistence adapter", () => {
  it("stays disabled by default under VITEST and when env credentials are missing", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "omb-supabase-"));
    const status = await initSupabasePersistence({ dataDir });
    expect(status.configured).toBe(false);
    expect(isSupabaseEnabled()).toBe(false);
  });

  it("hydrates bots, groups, messages, deals, and audit logs and performs write-through sync", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "omb-supabase-"));
    const mock = makeMockSupabase({
      bots: [{ id: "bot-1", data: { id: "bot-1", name: "Deal Lead", threadId: "t-1", installedPackage: { id: "deal-team" } } }],
      groups: [{ id: "grp-1", data: { id: "grp-1", name: "Deal Room", memberIds: ["bot-1"] } }],
      messages: [{
        thread_id: "t-1",
        id: "m-1",
        at: 1000,
        role: "user",
        kind: "text",
        text: "Run diligence",
        data: { id: "m-1", at: 1000, role: "user", kind: "text", text: "Run diligence" },
      }],
      states: [{ thread_id: "t-1", active_leaf_id: "m-1" }],
      deals: [{
        id: "acme-corp",
        updated_at: "2026-12-04T00:00:00.000Z",
        data: { id: "acme-corp", name: "Series A", company: "Acme Corp", status: "active", documents: [], botFindings: [], memo: "", updatedAt: "2026-12-04T00:00:00.000Z" },
      }],
      dealDocs: [{ deal_id: "acme-corp", id: "doc-1", file_name: "deck.pdf", storage_path: "acme-corp/doc-1_deck.pdf" }],
      auditLogs: [{
        id: "audit-1",
        timestamp: "2026-12-04T00:00:00.000Z",
        bot_id: "deal-lead",
        bot_name: "Deal Lead",
        deal_id: "acme-corp",
        action: "document_access",
        target: "deck.pdf",
        user_approval: "auto",
        status: "success",
      }],
    });

    const status = await initSupabasePersistence({
      dataDir,
      allowInTest: true,
      client: mock.client,
      env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-key" },
    });

    expect(status.connected).toBe(true);
    expect(status.bucketReady).toBe(true);
    expect(status.hydrated).toEqual({ bots: 1, groups: 1, messages: 1, deals: 1, auditLogs: 1 });
    expect(isSupabaseEnabled()).toBe(true);

    expect(JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dataDir, "groups.json"), "utf8"))).toHaveLength(1);
    expect(existsSync(join(dataDir, "deals", "acme-corp", "deal.json"))).toBe(true);
    expect(existsSync(join(dataDir, "deals", "acme-corp", "documents", "doc-1_deck.pdf"))).toBe(true);
    expect(readFileSync(join(dataDir, "audit", "audit.jsonl"), "utf8")).toContain("audit-1");

    const db = new DatabaseSync(join(dataDir, "messages.db"));
    const rows = db.prepare("SELECT id, text FROM messages WHERE thread_id = ?").all("t-1") as Array<{ id: string; text: string }>;
    db.close();
    expect(rows).toEqual([{ id: "m-1", text: "Run diligence" }]);

    // Write-through hooks queue upserts + uploads cleanly.
    queueSupabaseBotsSync([{ id: "bot-1", name: "Deal Lead" }]);
    queueSupabaseMessageSync("t-1", { id: "m-2", at: 2000, role: "bot", kind: "text", text: "Done" });
    queueSupabaseDealSync({ id: "acme-corp", name: "Series A", company: "Acme Corp", status: "active" });
    queueSupabaseDealDocSync("acme-corp", { id: "doc-2", mime: "text/plain", bytes: 5, extractedText: "hello" }, Buffer.from("hello"), "notes.txt");
    queueSupabaseAuditSync({ id: "audit-2", timestamp: "2026-12-04T01:00:00.000Z", botId: "deal-lead", botName: "Deal Lead", action: "decision", target: "ok", userApproval: "auto", status: "success" });

    await flushSupabaseSync();

    expect(mock.upserts.map((u) => u.table)).toEqual(
      expect.arrayContaining(["mybot_bots", "mybot_messages", "mybot_deals", "mybot_deal_documents", "mybot_audit_logs"]),
    );
    expect(mock.uploads).toEqual([{ bucket: "mybot-deal-documents", path: "acme-corp/doc-2_notes.txt", bytes: 5 }]);

    // Status route reports supabase active.
    let statusBody: unknown;
    const handler = createDatabaseRoutes();
    await handler({
      path: "/api/database/status",
      method: "GET",
      json: (_res: unknown, _code: number, body: unknown) => { statusBody = body; },
    } as any);
    expect(statusBody).toMatchObject({ ...getSupabaseStatus(), provider: "supabase", connected: true });
  });

  it("enables Row Level Security across every table in the Supabase schema", () => {
    for (const table of [
      "mybot_bots",
      "mybot_groups",
      "mybot_messages",
      "mybot_thread_state",
      "mybot_deals",
      "mybot_deal_documents",
      "mybot_audit_logs",
    ]) {
      expect(SUPABASE_SCHEMA_SQL).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    }
    expect(SUPABASE_SCHEMA_SQL).toContain("GRANT ALL PRIVILEGES ON TABLE");
    expect(SUPABASE_SCHEMA_SQL).toContain("TO service_role;");
  });

  it("hydrates and syncs system state (environment-id, sessions.json, config.json) across restarts", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "omb-supabase-sys-"));
    const savedEnvId = "11111111-2222-4333-8444-555555555555";
    const savedSessions = JSON.stringify({ version: 1, sessions: [{ id: "s1", tokenHash: "a".repeat(64) }] });
    const savedConfig = JSON.stringify({ openai: { key: "sk-persisted" } });
    const uploaded = new Map<string, string>();
    const client = {
      from() {
        const res = Promise.resolve({ data: [], error: null });
        let builder: unknown;
        builder = Object.assign(res, {
          select: () => builder,
          order: () => builder,
          limit: () => res,
          eq: () => builder,
          in: () => res,
          delete: () => builder,
          upsert: () => Promise.resolve({ data: null, error: null }),
        });
        return builder;
      },
      storage: {
        async getBucket() { return { data: { id: "mybot-deal-documents" }, error: null }; },
        async createBucket() { return { data: { name: "mybot-deal-documents" }, error: null }; },
        from() {
          return {
            async upload(path: string, bytes: Buffer) {
              uploaded.set(path, bytes.toString("utf8"));
              return { data: { path }, error: null };
            },
            async download(path: string) {
              if (path === "_system/environment-id") return { data: new Blob([savedEnvId]), error: null };
              if (path === "_system/sessions.json") return { data: new Blob([savedSessions]), error: null };
              if (path === "_system/config.json") return { data: new Blob([savedConfig]), error: null };
              return { data: null, error: { message: "not found" } };
            },
          };
        },
      },
    } as unknown as SupabaseClient;

    const status = await initSupabasePersistence({
      dataDir,
      allowInTest: true,
      client,
      env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-key" },
    });
    expect(status.connected).toBe(true);
    expect(readFileSync(join(dataDir, "environment-id"), "utf8").trim()).toBe(savedEnvId);
    expect(readFileSync(join(dataDir, "sessions.json"), "utf8")).toBe(savedSessions);
    expect(readFileSync(join(dataDir, "config.json"), "utf8")).toBe(savedConfig);

    queueSupabaseEnvironmentIdSync(savedEnvId);
    queueSupabaseSessionSync(savedSessions);
    queueSupabaseConfigSync(savedConfig);
    await flushSupabaseSync();
    expect(uploaded.get("_system/environment-id")).toBe(`${savedEnvId}\n`);
    expect(uploaded.get("_system/sessions.json")).toBe(savedSessions);
    expect(uploaded.get("_system/config.json")).toBe(savedConfig);
  });

  it("refuses to touch live Supabase when initialized for a temp test directory without allowInTest", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "omb-supabase-guard-"));
    const status = await initSupabasePersistence({
      dataDir,
      env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-key" },
    });
    expect(status.configured).toBe(false);
    expect(status.connected).toBe(false);
    expect(isSupabaseEnabled()).toBe(false);
  });
});
