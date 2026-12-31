import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { botAvatarUrlSchema } from "../shared/bot-avatar.ts";
import type { ModelCatalog, ModelSelection } from "./contracts.ts";
import { PROVIDER_KEY_KINDS, providerBaseUrl, type ProviderKeyKind } from "./provider-key-check.ts";
import { KEY_REJECTED_REASON, keyRejected } from "./key-rejections.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { isLoopback } from "./provider-key-check.ts";

export type PersonalKeyProvider = ProviderKeyKind;

export const PERSONAL_KEY_PROVIDERS: readonly PersonalKeyProvider[] = PROVIDER_KEY_KINDS;

export const PERSONAL_API_INSTANCE_IDS: ReadonlySet<string> = new Set([
  "openai",
  "claudeApi",
  "xaiApi",
  "openrouter",
  "geminiApi",
  "openaiCompat",
  "mistral",
  "cerebras",
  "groq",
  "meta",
]);

export function isPersonalKeyProvider(value: unknown): value is PersonalKeyProvider {
  return typeof value === "string" && (PERSONAL_KEY_PROVIDERS as readonly string[]).includes(value);
}

export interface StoredUserProfile {
  name?: string;
  email?: string;
  aboutMe?: string;
  avatarUrl?: string;
  avatarFile?: string;
  avatarMime?: string;
  avatarBase64?: string;
}

export interface UserProfileView {
  name: string;
  email: string;
  aboutMe: string;
  avatarUrl?: string;
}

export interface StoredUserKeys {
  keys: Partial<Record<PersonalKeyProvider, string>>;
  openaiCompatUrl?: string;
  botModels?: Record<string, ModelSelection>;
  profile?: StoredUserProfile;
  updatedAt?: string;
}

interface UserKeysFile {
  version: 1;
  users: Record<string, StoredUserKeys>;
}

export type UserKeysStatus =
  | {
      personal: true;
      owner: string;
      email?: string;
      keys: Record<PersonalKeyProvider, { configured: boolean }>;
      openaiCompatUrl: string;
    }
  | { personal: false };

export interface UserKeysPatch {
  keys?: Partial<Record<PersonalKeyProvider, string>>;
  openaiCompatUrl?: string;
}

/**
 * Stable per-person storage key derived strictly from the authenticated session
 * (`email:...` when present so Google/Email logins stay unified across sessions).
 * Loopback callers return `null` and continue using the local workspace config.
 */
export function userKeyOwner(auth: RequestAuth): string | null {
  if (auth.kind !== "session") return null;
  const email = auth.session.email?.trim().toLowerCase();
  if (email) return `email:${email}`;
  const userId = auth.session.userId?.trim();
  if (userId) return `user:${userId}`;
  return `session:${auth.session.id}`;
}

export function userKeyOwnerFromSender(sender?: { id?: string } | null): string | null {
  const id = sender?.id?.trim();
  if (!id) return null;
  return /^(email:|user:|session:)/.test(id) ? id : null;
}

export function personalProviderForInstance(instanceId: string, driverKind?: string): PersonalKeyProvider | null {
  if (instanceId === "openai") return "openai";
  if (instanceId === "openrouter") return "openrouter";
  if (instanceId === "geminiApi") return "gemini";
  if (instanceId === "claudeApi") return "anthropic";
  if (instanceId === "xaiApi" || driverKind === "grok") return "xai";
  if (driverKind === "mistral") return "mistral";
  if (driverKind === "cerebras") return "cerebras";
  if (driverKind === "groq") return "groq";
  if (driverKind === "meta") return "meta";
  if (instanceId === "openaiCompat" && (driverKind === undefined || driverKind === "openai-compat")) return "openaiCompat";
  return null;
}

export function validatePersonalKeyValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/[\s\r\n]/.test(trimmed)) {
    throw Object.assign(new Error("API keys cannot contain spaces or line breaks"), { status: 400 });
  }
  return trimmed;
}

export function validatePersonalCompatUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error("OpenAI-compatible base URL must be a valid URL"), { status: 400 });
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
    throw Object.assign(new Error("OpenAI-compatible base URL must use https (or http on localhost)"), { status: 400 });
  }
  return trimmed;
}

function emptyFile(): UserKeysFile {
  return { version: 1, users: {} };
}

function loadUserKeysFile(filePath: string): UserKeysFile {
  if (!existsSync(filePath)) return emptyFile();
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<UserKeysFile>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.users !== "object" || !parsed.users) {
      return emptyFile();
    }
    const users: Record<string, StoredUserKeys> = {};
    for (const [owner, entry] of Object.entries(parsed.users)) {
      if (!entry || typeof entry !== "object") continue;
      const keys: Partial<Record<PersonalKeyProvider, string>> = {};
      const rawKeys = (entry as { keys?: unknown }).keys;
      if (rawKeys && typeof rawKeys === "object") {
        for (const [provider, val] of Object.entries(rawKeys)) {
          if (isPersonalKeyProvider(provider) && typeof val === "string" && val.trim()) {
            keys[provider] = val.trim();
          }
        }
      }
      const rawBotModels = (entry as { botModels?: unknown }).botModels;
      const botModels: Record<string, ModelSelection> = {};
      if (rawBotModels && typeof rawBotModels === "object" && !Array.isArray(rawBotModels)) {
        for (const [botId, sel] of Object.entries(rawBotModels)) {
          if (!sel || typeof sel !== "object" || Array.isArray(sel)) continue;
          const rec = sel as { instanceId?: unknown; model?: unknown; effort?: unknown; variant?: unknown };
          if (typeof rec.instanceId === "string" && rec.instanceId.trim() && typeof rec.model === "string" && rec.model.trim()) {
            botModels[botId] = {
              instanceId: rec.instanceId.trim(),
              model: rec.model.trim(),
              ...(typeof rec.effort === "string" ? { effort: rec.effort as ModelSelection["effort"] } : {}),
              ...(typeof rec.variant === "string" ? { variant: rec.variant } : {}),
            };
          }
        }
      }
      const compatUrl = typeof (entry as { openaiCompatUrl?: unknown }).openaiCompatUrl === "string"
        ? (entry as { openaiCompatUrl: string }).openaiCompatUrl.trim()
        : undefined;
      const rawProfile = (entry as { profile?: unknown }).profile;
      let profile: StoredUserProfile | undefined;
      if (rawProfile && typeof rawProfile === "object" && !Array.isArray(rawProfile)) {
        const rec = rawProfile as Record<string, unknown>;
        const next: StoredUserProfile = {};
        if (typeof rec.name === "string") next.name = rec.name;
        if (typeof rec.email === "string") next.email = rec.email;
        if (typeof rec.aboutMe === "string") next.aboutMe = rec.aboutMe;
        if (typeof rec.avatarUrl === "string" && (rec.avatarUrl === "" || botAvatarUrlSchema.safeParse(rec.avatarUrl).success)) {
          next.avatarUrl = rec.avatarUrl;
        }
        if (typeof rec.avatarFile === "string" && rec.avatarFile.trim()) next.avatarFile = rec.avatarFile.trim();
        if (typeof rec.avatarMime === "string" && rec.avatarMime.trim()) next.avatarMime = rec.avatarMime.trim();
        if (typeof rec.avatarBase64 === "string" && rec.avatarBase64.trim()) next.avatarBase64 = rec.avatarBase64.trim();
        if (Object.keys(next).length > 0) profile = next;
      }
      const updatedAt = typeof (entry as { updatedAt?: unknown }).updatedAt === "string"
        ? (entry as { updatedAt: string }).updatedAt
        : undefined;
      if (Object.keys(keys).length > 0 || compatUrl || Object.keys(botModels).length > 0 || profile) {
        users[owner] = {
          keys,
          ...(compatUrl ? { openaiCompatUrl: compatUrl } : {}),
          ...(Object.keys(botModels).length > 0 ? { botModels } : {}),
          ...(profile ? { profile } : {}),
          ...(updatedAt ? { updatedAt } : {}),
        };
      }
    }
    return { version: 1, users };
  } catch {
    return emptyFile();
  }
}

export class UserKeyStore {
  readonly filePath: string;
  private data: UserKeysFile;
  private readonly onPersist?: () => void;
  private readonly catalogs = new Map<string, { fingerprint: string; catalog: ModelCatalog | null }>();

  constructor(dataDir: string, opts?: { onPersist?: () => void }) {
    this.filePath = join(dataDir, "user-keys.json");
    this.onPersist = opts?.onPersist;
    this.data = loadUserKeysFile(this.filePath);
  }

  reload(): void {
    this.data = loadUserKeysFile(this.filePath);
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(this.data, null, 2);
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.onPersist?.();
  }

  statusFor(auth: RequestAuth): UserKeysStatus;
  statusFor(owner: string | null, email?: string): UserKeysStatus;
  statusFor(authOrOwner: RequestAuth | string | null, email?: string): UserKeysStatus {
    const owner = typeof authOrOwner === "string" || authOrOwner === null
      ? authOrOwner
      : userKeyOwner(authOrOwner);
    const resolvedEmail = typeof authOrOwner === "object" && authOrOwner !== null && authOrOwner.kind === "session"
      ? authOrOwner.session.email
      : email;
    if (!owner) return { personal: false };
    const entry = this.data.users[owner];
    const keys = Object.fromEntries(
      PERSONAL_KEY_PROVIDERS.map((provider) => [provider, { configured: Boolean(entry?.keys?.[provider]) }]),
    ) as Record<PersonalKeyProvider, { configured: boolean }>;
    return {
      personal: true,
      owner,
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
      keys,
      openaiCompatUrl: entry?.openaiCompatUrl ?? "",
    };
  }

  keyFor(owner: string | null, provider: PersonalKeyProvider): string | undefined {
    if (!owner) return undefined;
    return this.data.users[owner]?.keys?.[provider];
  }

  compatUrlFor(owner: string | null): string | undefined {
    if (!owner) return undefined;
    return this.data.users[owner]?.openaiCompatUrl;
  }

  update(owner: string, patch: UserKeysPatch): Extract<UserKeysStatus, { personal: true }> {
    const existing = this.data.users[owner];
    const nextKeys: Partial<Record<PersonalKeyProvider, string>> = { ...existing?.keys };
    if (patch.keys) {
      for (const [provider, rawValue] of Object.entries(patch.keys)) {
        if (!isPersonalKeyProvider(provider)) {
          throw Object.assign(new Error(`Unknown provider: ${provider}`), { status: 400 });
        }
        if (typeof rawValue !== "string") {
          throw Object.assign(new Error(`Invalid API key value for ${provider}`), { status: 400 });
        }
        const cleaned = validatePersonalKeyValue(rawValue);
        if (cleaned) nextKeys[provider] = cleaned;
        else delete nextKeys[provider];
      }
    }

    let nextCompatUrl = existing?.openaiCompatUrl;
    if (patch.openaiCompatUrl !== undefined) {
      const cleanedUrl = validatePersonalCompatUrl(patch.openaiCompatUrl);
      nextCompatUrl = cleanedUrl || undefined;
    }

    const botModels = existing?.botModels && Object.keys(existing.botModels).length > 0 ? existing.botModels : undefined;
    const profile = existing?.profile && Object.keys(existing.profile).length > 0 ? existing.profile : undefined;
    if (Object.keys(nextKeys).length === 0 && !nextCompatUrl && !botModels && !profile) {
      delete this.data.users[owner];
    } else {
      this.data.users[owner] = {
        keys: nextKeys,
        ...(nextCompatUrl ? { openaiCompatUrl: nextCompatUrl } : {}),
        ...(botModels ? { botModels } : {}),
        ...(profile ? { profile } : {}),
        updatedAt: new Date().toISOString(),
      };
    }
    this.invalidateCatalogs(owner, patch);
    this.persist();
    return this.statusFor(owner) as Extract<UserKeysStatus, { personal: true }>;
  }

  private invalidateCatalogs(owner: string, patch: UserKeysPatch): void {
    for (const provider of Object.keys(patch.keys ?? {}) as PersonalKeyProvider[]) {
      this.catalogs.delete(`${owner}\0${provider}`);
    }
    if (patch.openaiCompatUrl !== undefined) this.catalogs.delete(`${owner}\0openaiCompat`);
  }

  async refreshCatalogs(
    owner: string,
    fetchCatalog: (input: { provider: PersonalKeyProvider; key: string; url: string }) => Promise<ModelCatalog | null>,
    options: { readCompatBaseUrl?: () => string; provider?: PersonalKeyProvider; force?: boolean } = {},
  ): Promise<void> {
    const targets: PersonalKeyProvider[] = options.provider ? [options.provider] : [...PERSONAL_KEY_PROVIDERS];
    await Promise.all(targets.map(async (provider) => {
      const key = this.keyFor(owner, provider);
      if (!key) return;
      const base = provider === "openaiCompat" ? (this.compatUrlFor(owner) ?? options.readCompatBaseUrl?.() ?? "") : undefined;
      const url = providerBaseUrl(provider, base);
      const fingerprint = `${key}\0${url}`;
      const cacheKey = `${owner}\0${provider}`;
      const existing = this.catalogs.get(cacheKey);
      if (!options.force && existing?.fingerprint === fingerprint) return;
      const catalog = await fetchCatalog({ provider, key, url }).catch(() => null);
      this.catalogs.set(cacheKey, { fingerprint, catalog });
    }));
  }

  cachedCatalog(owner: string, provider: PersonalKeyProvider, compatUrl?: string): ModelCatalog | null {
    const key = this.keyFor(owner, provider);
    if (!key) return null;
    const url = providerBaseUrl(provider, provider === "openaiCompat" ? (this.compatUrlFor(owner) ?? compatUrl) : undefined);
    const entry = this.catalogs.get(`${owner}\0${provider}`);
    return entry && entry.fingerprint === `${key}\0${url}` ? entry.catalog : null;
  }

  botModelFor(owner: string | null, botId: string): ModelSelection | undefined {
    if (!owner) return undefined;
    const saved = this.data.users[owner]?.botModels?.[botId];
    return saved ? structuredClone(saved) : undefined;
  }

  setBotModel(owner: string, botId: string, selection: ModelSelection): void {
    const existing = this.data.users[owner];
    const nextModels = { ...existing?.botModels, [botId]: structuredClone(selection) };
    this.data.users[owner] = {
      keys: existing?.keys ?? {},
      ...(existing?.openaiCompatUrl ? { openaiCompatUrl: existing.openaiCompatUrl } : {}),
      botModels: nextModels,
      ...(existing?.profile ? { profile: existing.profile } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.persist();
  }

  profileFor(authOrOwner: RequestAuth | string | null, fallbackEmail?: string): UserProfileView {
    const owner = typeof authOrOwner === "string" || authOrOwner === null
      ? authOrOwner
      : userKeyOwner(authOrOwner);
    const sessionEmail = typeof authOrOwner === "object" && authOrOwner !== null && authOrOwner.kind === "session"
      ? (authOrOwner.session.email?.trim() ?? "")
      : "";
    const ownerEmail = owner?.startsWith("email:") ? owner.slice("email:".length) : "";
    const defaultEmail = sessionEmail || fallbackEmail || ownerEmail;
    const saved = owner ? this.data.users[owner]?.profile : undefined;
    const avatarUrl = saved?.avatarUrl?.trim();
    return {
      name: saved?.name ?? "",
      email: saved?.email !== undefined ? saved.email : defaultEmail,
      aboutMe: saved?.aboutMe ?? "",
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  }

  updateProfile(
    owner: string,
    patch: { name?: string; email?: string; aboutMe?: string; avatarUrl?: string },
    readAvatarBytes?: (fileName: string) => { bytes: Buffer; mime: string } | null,
  ): UserProfileView {
    const existing = this.data.users[owner];
    const nextProfile: StoredUserProfile = { ...existing?.profile };
    if (patch.name !== undefined) nextProfile.name = patch.name;
    if (patch.email !== undefined) nextProfile.email = patch.email;
    if (patch.aboutMe !== undefined) nextProfile.aboutMe = patch.aboutMe;
    if (patch.avatarUrl !== undefined) {
      if (patch.avatarUrl === "") {
        delete nextProfile.avatarUrl;
        delete nextProfile.avatarFile;
        delete nextProfile.avatarMime;
        delete nextProfile.avatarBase64;
      } else {
        if (!botAvatarUrlSchema.safeParse(patch.avatarUrl).success) {
          throw Object.assign(new Error("Invalid avatarUrl"), { status: 400 });
        }
        nextProfile.avatarUrl = patch.avatarUrl;
        const fileName = patch.avatarUrl.slice("/api/attachments/".length);
        const stored = readAvatarBytes?.(fileName);
        if (stored && stored.bytes.byteLength <= 1_500_000) {
          nextProfile.avatarFile = fileName;
          nextProfile.avatarMime = stored.mime;
          nextProfile.avatarBase64 = stored.bytes.toString("base64");
        }
      }
    }
    this.data.users[owner] = {
      keys: existing?.keys ?? {},
      ...(existing?.openaiCompatUrl ? { openaiCompatUrl: existing.openaiCompatUrl } : {}),
      ...(existing?.botModels ? { botModels: existing.botModels } : {}),
      profile: nextProfile,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.profileFor(owner);
  }

  readAvatarAttachment(name: string): { bytes: Buffer; mime: string } | null {
    for (const entry of Object.values(this.data.users)) {
      const p = entry.profile;
      if (p?.avatarFile === name && p.avatarBase64 && p.avatarMime) {
        try {
          return { bytes: Buffer.from(p.avatarBase64, "base64"), mime: p.avatarMime };
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  /**
   * Resolves a bot's model selection strictly for `owner`:
   * uses `owner`'s saved per-bot selection if that engine is usable by `owner`,
   * otherwise defaults to `owner`'s own configured provider (never another user's choice),
   * or `{ instanceId: "", model: "" }` when `owner` has no available engine yet.
   */
  resolveBotModel(
    owner: string | null,
    botId: string,
    instances: ReadonlyArray<{ instanceId: string; driverKind?: string; models?: ModelCatalog; snapshot?: unknown; url?: string }>,
  ): ModelSelection {
    if (!owner) return { instanceId: "", model: "" };
    const projected = this.projectInstances(owner, instances);
    const isUsable = (inst: { instanceId: string; driverKind?: string; snapshot?: unknown }) => {
      const snap = inst.snapshot as { state?: unknown; authenticated?: unknown } | undefined;
      return snap?.state === "available" && snap.authenticated !== false;
    };
    const saved = this.botModelFor(owner, botId);
    if (saved) {
      const target = projected.find((inst) => inst.instanceId === saved.instanceId);
      if (target && isUsable(target)) {
        return { ...saved, model: saved.model || target.models?.default || "" };
      }
    }
    const personal = projected.find((inst) => {
      const provider = personalProviderForInstance(inst.instanceId, inst.driverKind);
      return Boolean(provider && this.keyFor(owner, provider)) && isUsable(inst);
    }) ?? projected.find((inst) => !personalProviderForInstance(inst.instanceId, inst.driverKind) && isUsable(inst));
    if (!personal) return { instanceId: "", model: "" };
    return { instanceId: personal.instanceId, model: personal.models?.default ?? "" };
  }

  turnOverrides(owner: string | null, instanceId: string, driverKind?: string): {
    apiKeyOverride?: string;
    apiUrlOverride?: string;
  } {
    if (!owner) return {};
    const provider = personalProviderForInstance(instanceId, driverKind);
    if (!provider) return {};
    const key = this.keyFor(owner, provider);
    if (!key) return {};
    const compatUrl = provider === "openaiCompat" ? this.compatUrlFor(owner) : undefined;
    return {
      apiKeyOverride: key,
      ...(compatUrl ? { apiUrlOverride: compatUrl } : {}),
    };
  }

  /** Resolves either a direct owner id or a hashed `personKey` (`p_...`) recorded on a stored message sender. */
  ownerForSender(sender?: { id?: string } | null): string | null {
    const direct = userKeyOwnerFromSender(sender);
    if (direct) return direct;
    const id = sender?.id?.trim();
    if (!id || !id.startsWith("p_")) return null;
    for (const owner of Object.keys(this.data.users)) {
      if (owner.startsWith("email:") && personKey({ id: "", email: owner.slice("email:".length) }) === id) return owner;
      if (owner.startsWith("session:") && personKey({ id: owner.slice("session:".length) }) === id) return owner;
    }
    return null;
  }

  /**
   * Projects instance availability for the calling signed-in user so saving a personal
   * key makes that provider ready only for that user without modifying global state.
   */
  projectInstances<T extends { instanceId: string; driverKind?: string; snapshot?: unknown; url?: string }>(
    owner: string | null,
    instances: readonly T[],
  ): T[] {
    if (!owner) return [...instances];
    return instances.map((instance) => {
      const provider = personalProviderForInstance(instance.instanceId, instance.driverKind);
      if (!provider) return instance;
      const personalKey = this.keyFor(owner, provider);
      if (!personalKey) return instance;
      const personalUrl = provider === "openaiCompat"
        ? (this.compatUrlFor(owner) ?? instance.url ?? providerBaseUrl("openaiCompat"))
        : providerBaseUrl(provider);
      const rejected = keyRejected(personalUrl, personalKey);
      const cachedModels = !rejected ? this.cachedCatalog(owner, provider, instance.url) : null;
      return {
        ...instance,
        ...(provider === "openaiCompat" && this.compatUrlFor(owner) ? { url: this.compatUrlFor(owner) } : {}),
        ...(cachedModels ? { models: cachedModels } : {}),
        snapshot: rejected
          ? { state: "available", authenticated: false, reason: KEY_REJECTED_REASON, version: null }
          : { state: "available", authenticated: true, version: null },
      };
    });
  }
}
