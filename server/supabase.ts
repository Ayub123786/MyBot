import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import type { RouteHandler } from "./routes/table.ts";
import { PASS } from "./routes/table.ts";

export const DEFAULT_SUPABASE_BUCKET = "mybot-deal-documents";

export const SUPABASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mybot_bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  section TEXT,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  section TEXT,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_messages (
  thread_id TEXT NOT NULL,
  id TEXT NOT NULL,
  at BIGINT NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  data JSONB NOT NULL,
  PRIMARY KEY (thread_id, id)
);

CREATE INDEX IF NOT EXISTS mybot_messages_thread_at_idx
  ON mybot_messages (thread_id, at);

CREATE TABLE IF NOT EXISTS mybot_thread_state (
  thread_id TEXT PRIMARY KEY,
  active_leaf_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_deals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT NOT NULL,
  stage TEXT,
  sector TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_deal_documents (
  deal_id TEXT NOT NULL,
  id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime TEXT,
  bytes BIGINT NOT NULL DEFAULT 0,
  storage_path TEXT,
  extracted_text TEXT,
  data JSONB NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (deal_id, id)
);

CREATE TABLE IF NOT EXISTS mybot_audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL,
  bot_id TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  deal_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  user_approval TEXT NOT NULL,
  status TEXT NOT NULL,
  metadata JSONB
);

CREATE INDEX IF NOT EXISTS mybot_audit_logs_timestamp_idx
  ON mybot_audit_logs (timestamp DESC);

CREATE INDEX IF NOT EXISTS mybot_audit_logs_deal_idx
  ON mybot_audit_logs (deal_id);

ALTER TABLE mybot_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_thread_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_deal_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_audit_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE mybot_bots, mybot_groups, mybot_messages, mybot_thread_state, mybot_deals, mybot_deal_documents, mybot_audit_logs FROM anon, authenticated;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE mybot_bots, mybot_groups, mybot_messages, mybot_thread_state, mybot_deals, mybot_deal_documents, mybot_audit_logs TO service_role;
`;

function scrubPostgresUrlCredentials(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s]+(@)/gi, "$1***$2");
}

export interface SupabaseStatus {
  configured: boolean;
  connected: boolean;
  tablesReady: boolean;
  bucketReady: boolean;
  bucket: string;
  url: string | null;
  lastError: string | null;
  hydrated: {
    bots: number;
    groups: number;
    messages: number;
    deals: number;
    auditLogs: number;
  };
}

export interface SupabaseInitOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  allowInTest?: boolean;
  client?: SupabaseClient;
}

let activeClient: SupabaseClient | null = null;
let activeBucket = DEFAULT_SUPABASE_BUCKET;
let syncChain: Promise<void> = Promise.resolve();
let statusState: SupabaseStatus = {
  configured: false,
  connected: false,
  tablesReady: false,
  bucketReady: false,
  bucket: DEFAULT_SUPABASE_BUCKET,
  url: null,
  lastError: null,
  hydrated: { bots: 0, groups: 0, messages: 0, deals: 0, auditLogs: 0 },
};

export function isSupabaseEnabled(): boolean {
  return activeClient !== null;
}

export function getSupabaseStatus(): SupabaseStatus {
  return { ...statusState, hydrated: { ...statusState.hydrated } };
}

export function resetSupabaseForTest(): void {
  activeClient = null;
  activeBucket = DEFAULT_SUPABASE_BUCKET;
  syncChain = Promise.resolve();
  statusState = {
    configured: false,
    connected: false,
    tablesReady: false,
    bucketReady: false,
    bucket: DEFAULT_SUPABASE_BUCKET,
    url: null,
    lastError: null,
    hydrated: { bots: 0, groups: 0, messages: 0, deals: 0, auditLogs: 0 },
  };
}

function enqueueSync(label: string, fn: (client: SupabaseClient) => Promise<void>): void {
  const client = activeClient;
  if (!client) return;
  syncChain = syncChain
    .then(() => fn(client))
    .catch((error) => {
      const message = scrubPostgresUrlCredentials(error instanceof Error ? error.message : String(error));
      statusState.lastError = `${label}: ${message}`;
      console.warn(`[supabase] ${statusState.lastError}`);
    });
}

export async function flushSupabaseSync(): Promise<void> {
  await syncChain;
}

async function applyPostgresSchema(databaseUrl: string, log?: (line: string) => void): Promise<boolean> {
  const isLocal = /localhost|127\.0\.0\.1/.test(databaseUrl);
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  });
  try {
    await pool.query(SUPABASE_SCHEMA_SQL);
    log?.("[supabase] verified Postgres tables via DATABASE_URL");
    return true;
  } catch (error) {
    const message = scrubPostgresUrlCredentials(error instanceof Error ? error.message : String(error));
    statusState.lastError = `schema migration failed: ${message}`;
    log?.(`[supabase] ${statusState.lastError}`);
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

async function ensureStorageBucket(client: SupabaseClient, bucket: string, log?: (line: string) => void): Promise<boolean> {
  try {
    const { data, error } = await client.storage.getBucket(bucket);
    if (!error && data) return true;
    const created = await client.storage.createBucket(bucket, { public: false });
    if (!created.error || /already exists/i.test(created.error.message)) return true;
    log?.(`[supabase] storage bucket check failed: ${created.error.message}`);
    return false;
  } catch (error) {
    log?.(`[supabase] storage bucket error: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function readJsonArray(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

function writeJsonPretty(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2));
}

async function hydrateBotsAndGroups(
  client: SupabaseClient,
  dataDir: string,
): Promise<{ bots: number; groups: number }> {
  let botsCount = 0;
  let groupsCount = 0;

  const botsRes = await client.from("mybot_bots").select("id, data");
  if (botsRes.error) throw new Error(`mybot_bots select: ${botsRes.error.message}`);
  const remoteBots = (botsRes.data ?? []).map((row) => row.data as Record<string, unknown>);
  const botsFile = join(dataDir, "bots.json");
  const localBots = readJsonArray(botsFile);

  if (remoteBots.length > 0 && localBots.length === 0) {
    writeJsonPretty(botsFile, remoteBots);
    botsCount = remoteBots.length;
    if (remoteBots.some((b) => (b.installedPackage as { id?: string } | undefined)?.id === "deal-team")) {
      const marker = join(dataDir, "deal-team-seeded.json");
      if (!existsSync(marker)) {
        writeFileSync(marker, `${JSON.stringify({ seededAt: new Date().toISOString(), restoredFromSupabase: true })}\n`);
      }
    }
  } else if (localBots.length > 0) {
    const localIds = new Set(localBots.map((b) => String(b.id ?? "")));
    const missingLocally = remoteBots.filter((b) => !localIds.has(String(b.id ?? "")));
    if (missingLocally.length > 0) {
      writeJsonPretty(botsFile, [...localBots, ...missingLocally]);
      botsCount = missingLocally.length;
    }
    const remoteIds = new Set(remoteBots.map((b) => String(b.id ?? "")));
    const missingRemotely = localBots.filter((b) => !remoteIds.has(String(b.id ?? "")));
    if (missingRemotely.length > 0) {
      await upsertBotsBatch(client, missingRemotely);
    }
  }

  const groupsRes = await client.from("mybot_groups").select("id, data");
  if (groupsRes.error) throw new Error(`mybot_groups select: ${groupsRes.error.message}`);
  const remoteGroups = (groupsRes.data ?? []).map((row) => row.data as Record<string, unknown>);
  const groupsFile = join(dataDir, "groups.json");
  const localGroups = readJsonArray(groupsFile);

  if (remoteGroups.length > 0 && localGroups.length === 0) {
    writeJsonPretty(groupsFile, remoteGroups);
    groupsCount = remoteGroups.length;
  } else if (localGroups.length > 0) {
    const localIds = new Set(localGroups.map((g) => String(g.id ?? "")));
    const missingLocally = remoteGroups.filter((g) => !localIds.has(String(g.id ?? "")));
    if (missingLocally.length > 0) {
      writeJsonPretty(groupsFile, [...localGroups, ...missingLocally]);
      groupsCount = missingLocally.length;
    }
    const remoteIds = new Set(remoteGroups.map((g) => String(g.id ?? "")));
    const missingRemotely = localGroups.filter((g) => !remoteIds.has(String(g.id ?? "")));
    if (missingRemotely.length > 0) {
      await upsertGroupsBatch(client, missingRemotely);
    }
  }

  return { bots: botsCount, groups: groupsCount };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SYSTEM_FILES: ReadonlyArray<{
  file: string;
  storagePath: string;
  isValid: (text: string) => boolean;
}> = [
  {
    file: "environment-id",
    storagePath: "_system/environment-id",
    isValid: (text) => UUID_PATTERN.test(text.trim()),
  },
  {
    file: "sessions.json",
    storagePath: "_system/sessions.json",
    isValid: (text) => {
      try {
        const parsed = JSON.parse(text) as { version?: unknown; sessions?: unknown };
        return Boolean(parsed && typeof parsed === "object" && parsed.version === 1 && Array.isArray(parsed.sessions));
      } catch {
        return false;
      }
    },
  },
  {
    file: "config.json",
    storagePath: "_system/config.json",
    isValid: (text) => {
      try {
        const parsed = JSON.parse(text);
        return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
      } catch {
        return false;
      }
    },
  },
  {
    file: "user-keys.json",
    storagePath: "_system/user-keys.json",
    isValid: (text) => {
      try {
        const parsed = JSON.parse(text) as { version?: unknown; users?: unknown };
        return Boolean(parsed && typeof parsed === "object" && parsed.version === 1 && parsed.users && typeof parsed.users === "object" && !Array.isArray(parsed.users));
      } catch {
        return false;
      }
    },
  },
  {
    file: "thread-starters.json",
    storagePath: "_system/thread-starters.json",
    isValid: (text) => {
      try {
        const parsed = JSON.parse(text);
        return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
      } catch {
        return false;
      }
    },
  },
];

async function hydrateSystemFiles(client: SupabaseClient, dataDir: string, bucket: string): Promise<number> {
  let restored = 0;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (const entry of SYSTEM_FILES) {
    const localPath = join(dataDir, entry.file);
    try {
      const downloaded = await client.storage.from(bucket).download(entry.storagePath);
      if (!downloaded.error && downloaded.data) {
        const remoteText = await downloaded.data.text();
        if (entry.isValid(remoteText) && !existsSync(localPath)) {
          writeFileSync(localPath, remoteText, { encoding: "utf8", mode: 0o600 });
          restored += 1;
        }
        continue;
      }
    } catch {
      // Missing remote object or transient download error: backfill from local if present.
    }
    if (existsSync(localPath)) {
      try {
        const localText = readFileSync(localPath, "utf8");
        if (entry.isValid(localText)) {
          await client.storage.from(bucket).upload(entry.storagePath, Buffer.from(localText, "utf8"), {
            contentType: entry.file.endsWith(".json") ? "application/json" : "text/plain",
            upsert: true,
          });
        }
      } catch {
        // Non-fatal
      }
    }
  }
  return restored;
}

async function hydrateMessages(client: SupabaseClient, dataDir: string): Promise<number> {
  const dbPath = join(dataDir, "messages.db");
  const remoteMessages: Array<{ thread_id: string; id: string; at: number; role: string; kind: string; text: string | null; data: unknown }> = [];
  const PAGE_SIZE = 1000;
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const query = client
      .from("mybot_messages")
      .select("thread_id, id, at, role, kind, text, data")
      .order("at", { ascending: true }) as unknown as {
        range?: (from: number, to: number) => Promise<{ data: typeof remoteMessages | null; error: { message: string } | null }>;
      } & Promise<{ data: typeof remoteMessages | null; error: { message: string } | null }>;
    const msgRes = typeof query.range === "function"
      ? await query.range(offset, offset + PAGE_SIZE - 1)
      : await query;
    if (msgRes.error) throw new Error(`mybot_messages select: ${msgRes.error.message}`);
    const batch = msgRes.data ?? [];
    remoteMessages.push(...batch);
    if (typeof query.range !== "function" || batch.length < PAGE_SIZE) break;
  }

  const stateRes = await client.from("mybot_thread_state").select("thread_id, active_leaf_id");
  if (stateRes.error) throw new Error(`mybot_thread_state select: ${stateRes.error.message}`);
  const remoteStates = stateRes.data ?? [];

  if (remoteMessages.length === 0 && remoteStates.length === 0 && !existsSync(dbPath)) {
    return 0;
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  let imported = 0;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        at INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT,
        json TEXT NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE TABLE IF NOT EXISTS thread_state (
        thread_id TEXT PRIMARY KEY,
        active_leaf_id TEXT
      );
    `);

    const insertMsg = db.prepare(
      "INSERT OR IGNORE INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of remoteMessages) {
      const info = insertMsg.run(
        String(row.thread_id),
        String(row.id),
        Number(row.at),
        String(row.role),
        String(row.kind),
        row.text === null || row.text === undefined ? null : String(row.text),
        JSON.stringify(row.data),
      );
      if (Number(info.changes) > 0) imported += 1;
    }

    const insertLeaf = db.prepare(
      "INSERT OR IGNORE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)",
    );
    for (const st of remoteStates) {
      insertLeaf.run(
        String(st.thread_id),
        st.active_leaf_id === null || st.active_leaf_id === undefined ? null : String(st.active_leaf_id),
      );
    }

    // Backfill any local messages that aren't in Supabase yet.
    const remoteKeys = new Set(remoteMessages.map((r) => `${String(r.thread_id)}\u0000${String(r.id)}`));
    const localRows = db.prepare("SELECT thread_id, id, at, role, kind, text, json FROM messages").all() as Array<{
      thread_id: string; id: string; at: number; role: string; kind: string; text: string | null; json: string;
    }>;
    const toPush = localRows
      .filter((r) => !remoteKeys.has(`${r.thread_id}\u0000${r.id}`))
      .map((r) => ({
        thread_id: r.thread_id,
        id: r.id,
        at: r.at,
        role: r.role,
        kind: r.kind,
        text: r.text,
        data: JSON.parse(r.json),
      }));
    for (let i = 0; i < toPush.length; i += 200) {
      const batch = toPush.slice(i, i + 200);
      await client.from("mybot_messages").upsert(batch, { onConflict: "thread_id,id" });
    }
  } finally {
    db.close();
  }
  return imported;
}

async function hydrateDeals(client: SupabaseClient, dataDir: string, bucket: string): Promise<number> {
  const dealsDir = join(dataDir, "deals");
  mkdirSync(dealsDir, { recursive: true, mode: 0o700 });

  const dealsRes = await client.from("mybot_deals").select("id, data, updated_at");
  if (dealsRes.error) throw new Error(`mybot_deals select: ${dealsRes.error.message}`);
  const remoteDeals = dealsRes.data ?? [];

  const docsRes = await client.from("mybot_deal_documents").select("deal_id, id, file_name, storage_path");
  const remoteDocs = docsRes.error ? [] : (docsRes.data ?? []);

  let restored = 0;
  for (const row of remoteDeals) {
    const deal = row.data as { id: string; updatedAt?: string };
    const id = String(deal.id || row.id);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) continue;
    const dir = join(dealsDir, id);
    const dealFile = join(dir, "deal.json");
    let shouldWrite = !existsSync(dealFile);
    if (!shouldWrite) {
      try {
        const local = JSON.parse(readFileSync(dealFile, "utf8")) as { updatedAt?: string };
        const remoteMs = Date.parse(deal.updatedAt ?? String(row.updated_at ?? ""));
        const localMs = Date.parse(local.updatedAt ?? "");
        if (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs)) {
          shouldWrite = true;
        }
      } catch {
        shouldWrite = true;
      }
    }
    if (shouldWrite) {
      mkdirSync(join(dir, "documents"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dir, "extracted"), { recursive: true, mode: 0o700 });
      writeFileSync(dealFile, JSON.stringify(deal, null, 2), "utf8");
      restored += 1;
    }
  }

  for (const docRow of remoteDocs) {
    if (!docRow.storage_path || !docRow.deal_id || !docRow.file_name) continue;
    const dealId = String(docRow.deal_id);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(dealId)) continue;
    const safeName = String(docRow.file_name).replace(/[^a-zA-Z0-9._-]/g, "_");
    const destDir = join(dealsDir, dealId, "documents");
    const dest = join(destDir, `${String(docRow.id)}_${safeName}`);
    if (existsSync(dest)) continue;
    try {
      const downloaded = await client.storage.from(bucket).download(String(docRow.storage_path));
      if (!downloaded.error && downloaded.data) {
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        writeFileSync(dest, Buffer.from(await downloaded.data.arrayBuffer()));
      }
    } catch {
      // Non-fatal: extracted text inside deal.json remains available.
    }
  }

  // Push local-only deals to Supabase.
  const remoteIds = new Set(remoteDeals.map((r) => String(r.id)));
  for (const entry of readdirSync(dealsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dealFile = join(dealsDir, entry.name, "deal.json");
    if (!existsSync(dealFile)) continue;
    try {
      const deal = JSON.parse(readFileSync(dealFile, "utf8")) as Record<string, unknown>;
      if (!remoteIds.has(String(deal.id ?? entry.name))) {
        await upsertDealRow(client, deal);
      }
    } catch {
      // Skip malformed local folder
    }
  }

  return restored;
}

async function hydrateAuditLogs(client: SupabaseClient, dataDir: string): Promise<number> {
  const auditDir = join(dataDir, "audit");
  const auditFile = join(auditDir, "audit.jsonl");
  mkdirSync(auditDir, { recursive: true, mode: 0o700 });

  const localEntries: Array<Record<string, unknown>> = [];
  if (existsSync(auditFile)) {
    for (const line of readFileSync(auditFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        localEntries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {}
    }
  }
  const localIds = new Set(localEntries.map((e) => String(e.id ?? "")));

  const res = await client
    .from("mybot_audit_logs")
    .select("id, timestamp, bot_id, bot_name, deal_id, action, target, user_approval, status, metadata")
    .order("timestamp", { ascending: true })
    .limit(5000);
  if (res.error) throw new Error(`mybot_audit_logs select: ${res.error.message}`);
  const remoteRows = res.data ?? [];

  let addedLocally = 0;
  const merged = [...localEntries];
  for (const r of remoteRows) {
    const id = String(r.id);
    if (localIds.has(id)) continue;
    merged.push({
      id,
      timestamp: r.timestamp,
      botId: r.bot_id,
      botName: r.bot_name,
      ...(r.deal_id ? { dealId: r.deal_id } : {}),
      action: r.action,
      target: r.target,
      userApproval: r.user_approval,
      status: r.status,
      ...(r.metadata ? { metadata: r.metadata } : {}),
    });
    addedLocally += 1;
  }

  if (addedLocally > 0) {
    merged.sort((a, b) => Date.parse(String(a.timestamp ?? "")) - Date.parse(String(b.timestamp ?? "")));
    writeFileSync(auditFile, `${merged.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  }

  const remoteIds = new Set(remoteRows.map((r) => String(r.id)));
  const missingRemotely = localEntries.filter((e) => !remoteIds.has(String(e.id ?? "")));
  for (let i = 0; i < missingRemotely.length; i += 200) {
    const rows = missingRemotely.slice(i, i + 200).map(toAuditRow);
    await client.from("mybot_audit_logs").upsert(rows, { onConflict: "id" });
  }

  return addedLocally;
}

export async function initSupabasePersistence(options: SupabaseInitOptions): Promise<SupabaseStatus> {
  const env = options.env ?? process.env;
  const inTempDir = resolve(options.dataDir).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase());
  if ((!options.allowInTest && (env.VITEST || env.FAKE_CLAUDE_MODE || (!options.client && inTempDir))) || env.OMB_TEST_SEALED_PATH) {
    return getSupabaseStatus();
  }

  const url = env.SUPABASE_URL?.trim() || null;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;
  const anonKey = env.SUPABASE_ANON_KEY?.trim() || null;
  const key = serviceRoleKey || anonKey;
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  const bucket = env.SUPABASE_STORAGE_BUCKET?.trim() || DEFAULT_SUPABASE_BUCKET;

  if (!options.client && (!url || !key)) {
    statusState = {
      configured: false,
      connected: false,
      tablesReady: false,
      bucketReady: false,
      bucket,
      url,
      lastError: null,
      hydrated: { bots: 0, groups: 0, messages: 0, deals: 0, auditLogs: 0 },
    };
    return getSupabaseStatus();
  }

  if (!options.client && !serviceRoleKey && anonKey) {
    options.log?.(
      "[supabase] warning: SUPABASE_SERVICE_ROLE_KEY is unset and fallback SUPABASE_ANON_KEY will be blocked by RLS; set SUPABASE_SERVICE_ROLE_KEY on the server.",
    );
  }

  statusState.configured = true;
  statusState.url = url;
  statusState.bucket = bucket;
  statusState.lastError = null;
  activeBucket = bucket;

  let tablesReady = false;
  if (databaseUrl) {
    tablesReady = await applyPostgresSchema(databaseUrl, options.log);
  }

  const client = options.client ?? createClient(url!, key!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    statusState.bucketReady = await ensureStorageBucket(client, bucket, options.log);
    const systemRestored = statusState.bucketReady ? await hydrateSystemFiles(client, options.dataDir, bucket) : 0;

    const probe = await client.from("mybot_deals").select("id").limit(1);
    if (probe.error) {
      throw new Error(probe.error.message);
    }
    tablesReady = true;
    statusState.tablesReady = true;
    statusState.connected = true;

    const [{ bots, groups }, messages, deals, auditLogs] = await Promise.all([
      hydrateBotsAndGroups(client, options.dataDir),
      hydrateMessages(client, options.dataDir),
      hydrateDeals(client, options.dataDir, bucket),
      hydrateAuditLogs(client, options.dataDir),
    ]);

    activeClient = client;
    statusState.hydrated = { bots, groups, messages, deals, auditLogs };
    options.log?.(
      `[supabase] connected to ${url ?? "injected-client"} (hydrated deals=${deals}, bots=${bots}, groups=${groups}, messages=${messages}, audit=${auditLogs}, system=${systemRestored})`,
    );
  } catch (error) {
    const message = scrubPostgresUrlCredentials(error instanceof Error ? error.message : String(error));
    statusState.connected = false;
    statusState.tablesReady = tablesReady;
    statusState.lastError = message;
    activeClient = statusState.bucketReady ? client : null;
    options.log?.(
      `[supabase] initialization warning (falling back to local storage): ${message}. Ensure supabase/schema.sql has been applied or provide DATABASE_URL.`,
    );
  }

  return getSupabaseStatus();
}

async function upsertBotsBatch(client: SupabaseClient, bots: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  if (!bots.length) return;
  const rows = bots.map((b) => ({
    id: String(b.id),
    name: String(b.name ?? "Bot"),
    section: typeof b.section === "string" ? b.section : null,
    data: b,
    updated_at: new Date().toISOString(),
  }));
  const { error } = await client.from("mybot_bots").upsert(rows, { onConflict: "id" });
  if (error) throw new Error(error.message);
}

async function upsertGroupsBatch(client: SupabaseClient, groups: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  if (!groups.length) return;
  const rows = groups.map((g) => ({
    id: String(g.id),
    name: String(g.name ?? "Room"),
    section: typeof g.section === "string" ? g.section : null,
    data: g,
    updated_at: new Date().toISOString(),
  }));
  const { error } = await client.from("mybot_groups").upsert(rows, { onConflict: "id" });
  if (error) throw new Error(error.message);
}

async function upsertDealRow(client: SupabaseClient, deal: Record<string, unknown>): Promise<void> {
  const { error } = await client.from("mybot_deals").upsert({
    id: String(deal.id),
    name: String(deal.name ?? ""),
    company: String(deal.company ?? ""),
    stage: typeof deal.stage === "string" ? deal.stage : null,
    sector: typeof deal.sector === "string" ? deal.sector : null,
    status: typeof deal.status === "string" ? deal.status : "active",
    data: deal,
    created_at: typeof deal.createdAt === "string" ? deal.createdAt : new Date().toISOString(),
    updated_at: typeof deal.updatedAt === "string" ? deal.updatedAt : new Date().toISOString(),
  }, { onConflict: "id" });
  if (error) throw new Error(error.message);
}

function toAuditRow(entry: Record<string, unknown>) {
  return {
    id: String(entry.id),
    timestamp: String(entry.timestamp ?? new Date().toISOString()),
    bot_id: String(entry.botId ?? ""),
    bot_name: String(entry.botName ?? ""),
    deal_id: typeof entry.dealId === "string" ? entry.dealId : null,
    action: String(entry.action ?? "decision"),
    target: String(entry.target ?? ""),
    user_approval: String(entry.userApproval ?? "auto"),
    status: String(entry.status ?? "success"),
    metadata: entry.metadata ?? null,
  };
}

export function queueSupabaseBotsSync(bots: ReadonlyArray<Record<string, unknown>>): void {
  const snapshot = structuredClone(bots) as Array<Record<string, unknown>>;
  enqueueSync("syncBots", async (client) => {
    await upsertBotsBatch(client, snapshot);
    const keepIds = new Set(snapshot.map((b) => String(b.id)));
    const existing = await client.from("mybot_bots").select("id");
    if (!existing.error && existing.data) {
      const removed = existing.data.map((r) => String(r.id)).filter((id) => !keepIds.has(id));
      if (removed.length) await client.from("mybot_bots").delete().in("id", removed);
    }
  });
}

export function queueSupabaseGroupsSync(groups: ReadonlyArray<Record<string, unknown>>): void {
  const snapshot = structuredClone(groups) as Array<Record<string, unknown>>;
  enqueueSync("syncGroups", async (client) => {
    await upsertGroupsBatch(client, snapshot);
    const keepIds = new Set(snapshot.map((g) => String(g.id)));
    const existing = await client.from("mybot_groups").select("id");
    if (!existing.error && existing.data) {
      const removed = existing.data.map((r) => String(r.id)).filter((id) => !keepIds.has(id));
      if (removed.length) await client.from("mybot_groups").delete().in("id", removed);
    }
  });
}

export function queueSupabaseMessageSync(
  threadId: string,
  message: { id: string; at: number; role: string; kind: string; text?: string },
): void {
  const copy = structuredClone(message) as typeof message;
  enqueueSync("syncMessage", async (client) => {
    const { error } = await client.from("mybot_messages").upsert({
      thread_id: threadId,
      id: copy.id,
      at: copy.at,
      role: copy.role,
      kind: copy.kind,
      text: copy.text ?? null,
      data: copy,
    }, { onConflict: "thread_id,id" });
    if (error) throw new Error(error.message);
  });
}

export function queueSupabaseThreadLeafSync(threadId: string, activeLeafId: string | null): void {
  enqueueSync("syncThreadLeaf", async (client) => {
    const { error } = await client.from("mybot_thread_state").upsert({
      thread_id: threadId,
      active_leaf_id: activeLeafId,
      updated_at: new Date().toISOString(),
    }, { onConflict: "thread_id" });
    if (error) throw new Error(error.message);
  });
}

export function queueSupabaseThreadsDelete(threadIds: readonly string[]): void {
  if (!threadIds.length) return;
  const ids = [...threadIds];
  enqueueSync("deleteThreads", async (client) => {
    await client.from("mybot_messages").delete().in("thread_id", ids);
    await client.from("mybot_thread_state").delete().in("thread_id", ids);
  });
}

export function queueSupabaseDealSync(deal: Record<string, unknown>): void {
  const snapshot = structuredClone(deal) as Record<string, unknown>;
  enqueueSync("syncDeal", async (client) => {
    await upsertDealRow(client, snapshot);
  });
}

export function queueSupabaseDealDelete(dealId: string): void {
  enqueueSync("deleteDeal", async (client) => {
    await client.from("mybot_deal_documents").delete().eq("deal_id", dealId);
    await client.from("mybot_deals").delete().eq("id", dealId);
  });
}

export function queueSupabaseDealDocSync(
  dealId: string,
  doc: Record<string, unknown>,
  fileBytes: Buffer,
  sanitizedFileName: string,
): void {
  const docCopy = structuredClone(doc) as Record<string, unknown>;
  const bytesCopy = Buffer.from(fileBytes);
  const docId = String(docCopy.id ?? "");
  const storagePath = `${dealId}/${docId}_${sanitizedFileName}`;
  enqueueSync("syncDealDocument", async (client) => {
    if (statusState.bucketReady) {
      const upload = await client.storage.from(activeBucket).upload(storagePath, bytesCopy, {
        contentType: typeof docCopy.mime === "string" ? docCopy.mime : "application/octet-stream",
        upsert: true,
      });
      if (upload.error) {
        statusState.lastError = `storage upload: ${upload.error.message}`;
      }
    }
    const { error } = await client.from("mybot_deal_documents").upsert({
      deal_id: dealId,
      id: docId,
      file_name: sanitizedFileName,
      mime: typeof docCopy.mime === "string" ? docCopy.mime : null,
      bytes: typeof docCopy.bytes === "number" ? docCopy.bytes : bytesCopy.length,
      storage_path: storagePath,
      extracted_text: typeof docCopy.extractedText === "string" ? docCopy.extractedText : null,
      data: docCopy,
      uploaded_at: typeof docCopy.uploadedAt === "string" ? docCopy.uploadedAt : new Date().toISOString(),
    }, { onConflict: "deal_id,id" });
    if (error) throw new Error(error.message);
  });
}

function queueSystemFileSync(label: string, storagePath: string, content: string, contentType: string): void {
  enqueueSync(label, async (client) => {
    if (!statusState.bucketReady) return;
    const upload = await client.storage.from(activeBucket).upload(storagePath, Buffer.from(content, "utf8"), {
      contentType,
      upsert: true,
    });
    if (upload.error) throw new Error(upload.error.message);
  });
}

export function queueSupabaseEnvironmentIdSync(environmentId: string): void {
  const trimmed = environmentId.trim();
  if (!UUID_PATTERN.test(trimmed)) return;
  queueSystemFileSync("syncEnvironmentId", "_system/environment-id", `${trimmed}\n`, "text/plain");
}

export function queueSupabaseSessionSync(rawSessionsJson: string): void {
  queueSystemFileSync("syncSessions", "_system/sessions.json", rawSessionsJson, "application/json");
}

export function queueSupabaseConfigSync(rawConfigJson: string): void {
  queueSystemFileSync("syncConfig", "_system/config.json", rawConfigJson, "application/json");
}

export function queueSupabaseUserKeysSync(rawUserKeysJson: string): void {
  queueSystemFileSync("syncUserKeys", "_system/user-keys.json", rawUserKeysJson, "application/json");
}

export function queueSupabaseThreadStartersSync(rawThreadStartersJson: string): void {
  queueSystemFileSync("syncThreadStarters", "_system/thread-starters.json", rawThreadStartersJson, "application/json");
}

export function queueSupabaseAuditSync(entry: Record<string, unknown>): void {
  const row = toAuditRow(structuredClone(entry) as Record<string, unknown>);
  enqueueSync("syncAuditLog", async (client) => {
    const { error } = await client.from("mybot_audit_logs").upsert(row, { onConflict: "id" });
    if (error) throw new Error(error.message);
  });
}

export function createDatabaseRoutes(): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method === "GET" && path === "/api/database/status") {
      return json(res, 200, { provider: isSupabaseEnabled() ? "supabase" : "local-sqlite", ...getSupabaseStatus() });
    }
    return PASS;
  };
}
