import type { ModelCatalog } from "../contracts.ts";
import { checkProviderKey, providerBaseUrl } from "../provider-key-check.ts";
import { noteKeyAccepted, noteKeyRejected } from "../key-rejections.ts";
import {
  PERSONAL_API_INSTANCE_IDS,
  isPersonalKeyProvider,
  userKeyOwner,
  validatePersonalCompatUrl,
  type PersonalKeyProvider,
  type UserKeyStore,
} from "../user-keys.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface PersonalInstanceShape {
  instanceId: string;
  driverKind?: string;
  displayName?: string;
  enabled?: boolean;
  access?: string;
  models?: unknown;
  snapshot?: unknown;
  icon?: unknown;
  url?: string;
}

export interface UserKeyRouteDeps {
  userKeys: UserKeyStore;
  readCompatBaseUrl?: () => string;
  hostedModels?: boolean;
  describePersonalInstances?: () => Promise<PersonalInstanceShape[]>;
  fetchCatalog?: (input: { provider: PersonalKeyProvider; key: string; url: string }) => Promise<ModelCatalog | null>;
}

export function createUserKeyRoutes(deps: UserKeyRouteDeps): RouteHandler {
  const { userKeys, readCompatBaseUrl, hostedModels, describePersonalInstances, fetchCatalog } = deps;

  const projectPersonalInstances = async (owner: string | null) => {
    if (!owner || !describePersonalInstances) return undefined;
    try {
      if (fetchCatalog) await userKeys.refreshCatalogs(owner, fetchCatalog, { readCompatBaseUrl });
      const raw = await describePersonalInstances();
      const filtered = raw
        .filter((row) => PERSONAL_API_INSTANCE_IDS.has(row.instanceId))
        .map(({ instanceId, driverKind, displayName, enabled, access, models, snapshot, icon }) => ({
          instanceId, driverKind, displayName, enabled, access, models, snapshot, icon,
        }));
      return userKeys.projectInstances(owner, filtered);
    } catch {
      return undefined;
    }
  };

  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method === "GET" && path === "/api/user-keys") {
      const status = userKeys.statusFor(auth);
      if (!status.personal) return json(res, 200, status);
      const instances = await projectPersonalInstances(status.owner);
      return json(res, 200, { ...status, ...(instances ? { instances } : {}) });
    }

    if (method === "PUT" && path === "/api/user-keys") {
      const owner = userKeyOwner(auth);
      if (!owner) {
        return json(res, 400, { error: "Personal API keys are only available when signed in." });
      }
      if (hostedModels) {
        return json(res, 403, { error: "Provider keys are managed by the host." });
      }
      const raw = await readBody(req);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return json(res, 400, { error: "Expected a JSON object." });
      }
      const body = raw as Record<string, unknown>;
      const patchKeys: Partial<Record<PersonalKeyProvider, string>> = {};
      if (body.keys !== undefined) {
        if (!body.keys || typeof body.keys !== "object" || Array.isArray(body.keys)) {
          return json(res, 400, { error: "keys must be an object mapping provider names to strings." });
        }
        for (const [provider, val] of Object.entries(body.keys as Record<string, unknown>)) {
          if (!isPersonalKeyProvider(provider)) {
            return json(res, 400, { error: `Unsupported personal provider "${provider}".` });
          }
          if (typeof val !== "string") {
            return json(res, 400, { error: `Invalid key value for "${provider}".` });
          }
          patchKeys[provider] = val;
        }
      }
      let openaiCompatUrl: string | undefined;
      if (body.openaiCompatUrl !== undefined) {
        if (typeof body.openaiCompatUrl !== "string") {
          return json(res, 400, { error: "openaiCompatUrl must be a string." });
        }
        openaiCompatUrl = body.openaiCompatUrl;
      }
      try {
        const status = userKeys.update(owner, {
          ...(Object.keys(patchKeys).length > 0 ? { keys: patchKeys } : {}),
          ...(openaiCompatUrl !== undefined ? { openaiCompatUrl } : {}),
        });
        const instances = await projectPersonalInstances(owner);
        return json(res, 200, {
          ...status,
          ...(auth.kind === "session" && auth.session.email ? { email: auth.session.email } : {}),
          ...(instances ? { instances } : {}),
        });
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 400;
        return json(res, status, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    if (method === "POST" && path === "/api/user-keys/test") {
      const owner = userKeyOwner(auth);
      if (!owner) {
        return json(res, 400, { error: "Personal API keys are only available when signed in." });
      }
      const raw = await readBody(req);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      if (!isPersonalKeyProvider(body.provider)) {
        return json(res, 400, { error: "Unknown or unsupported provider for key test." });
      }
      const provider = body.provider;
      const suppliedKey = typeof body.key === "string" && body.key.trim() ? body.key.trim() : undefined;
      const key = suppliedKey ?? userKeys.keyFor(owner, provider);
      if (!key) {
        return json(res, 400, { error: "No personal key saved for this provider." });
      }
      let url: string | undefined;
      if (provider === "openaiCompat") {
        const rawUrl = typeof body.url === "string" ? body.url : (userKeys.compatUrlFor(owner) ?? readCompatBaseUrl?.() ?? "");
        if (rawUrl) {
          try {
            url = validatePersonalCompatUrl(rawUrl) || undefined;
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      const verdict = await checkProviderKey({ provider, key, url });
      if (provider !== "anthropic") {
        const checkedUrl = providerBaseUrl(provider, url);
        if (verdict.ok) {
          noteKeyAccepted(checkedUrl, key);
          if (fetchCatalog) await userKeys.refreshCatalogs(owner, fetchCatalog, { readCompatBaseUrl, provider, force: true });
        } else if (verdict.reason === "rejected") {
          noteKeyRejected(checkedUrl, key);
        }
      }
      return json(res, 200, verdict);
    }

    return PASS;
  };
}
