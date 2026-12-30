import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

export interface StoredUserKeys {
  keys: Partial<Record<PersonalKeyProvider, string>>;
  openaiCompatUrl?: string;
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
      const compatUrl = typeof (entry as { openaiCompatUrl?: unknown }).openaiCompatUrl === "string"
        ? (entry as { openaiCompatUrl: string }).openaiCompatUrl.trim()
        : undefined;
      const updatedAt = typeof (entry as { updatedAt?: unknown }).updatedAt === "string"
        ? (entry as { updatedAt: string }).updatedAt
        : undefined;
      if (Object.keys(keys).length > 0 || compatUrl) {
        users[owner] = { keys, ...(compatUrl ? { openaiCompatUrl: compatUrl } : {}), ...(updatedAt ? { updatedAt } : {}) };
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

    if (Object.keys(nextKeys).length === 0 && !nextCompatUrl) {
      delete this.data.users[owner];
    } else {
      this.data.users[owner] = {
        keys: nextKeys,
        ...(nextCompatUrl ? { openaiCompatUrl: nextCompatUrl } : {}),
        updatedAt: new Date().toISOString(),
      };
    }
    this.persist();
    return this.statusFor(owner) as Extract<UserKeysStatus, { personal: true }>;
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
    instances: T[],
  ): T[] {
    if (!owner) return instances;
    return instances.map((instance) => {
      const provider = personalProviderForInstance(instance.instanceId, instance.driverKind);
      if (!provider) return instance;
      const personalKey = this.keyFor(owner, provider);
      if (!personalKey) return instance;
      const personalUrl = provider === "openaiCompat"
        ? (this.compatUrlFor(owner) ?? instance.url ?? providerBaseUrl("openaiCompat"))
        : providerBaseUrl(provider);
      const rejected = keyRejected(personalUrl, personalKey);
      return {
        ...instance,
        ...(provider === "openaiCompat" && this.compatUrlFor(owner) ? { url: this.compatUrlFor(owner) } : {}),
        snapshot: rejected
          ? { state: "available", authenticated: false, reason: KEY_REJECTED_REASON, version: null }
          : { state: "available", authenticated: true, version: null },
      };
    });
  }
}
