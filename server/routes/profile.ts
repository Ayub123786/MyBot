import { z } from "zod";
import { botAvatarUrlSchema } from "../../shared/bot-avatar.ts";
import { readAttachment } from "../attachments.ts";
import { loadConfig, saveConfig, type AppConfig } from "../config.ts";
import { userKeyOwner, type UserKeyStore } from "../user-keys.ts";
import { PASS, type RouteHandler } from "./table.ts";

const optionalText = z.string().trim().max(500).optional();
const profilePatchSchema = z.object({
  name: optionalText,
  email: optionalText,
  aboutMe: z.string().max(24_000).optional(),
  avatarUrl: z.union([z.literal(""), botAvatarUrlSchema]).optional(),
});

export interface ProfileRouteDeps {
  cfg: AppConfig;
  userKeys: UserKeyStore;
  personalChatsEnabled: boolean;
  configStatus: () => Record<string, unknown>;
  broadcast: (payload: Record<string, unknown>) => void;
}

/** Handles per-user profile reads/updates (`GET/PUT /api/profile`) for both admins and signed-in clients. */
export function createProfileRoutes(deps: ProfileRouteDeps): RouteHandler {
  const { cfg, userKeys, personalChatsEnabled, configStatus, broadcast } = deps;

  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/profile") return PASS;

    const owner = userKeyOwner(auth);
    if (method === "GET") {
      if (personalChatsEnabled && owner) {
        return json(res, 200, { profile: userKeys.profileFor(auth) });
      }
      const isAdmin = auth.kind === "loopback" || auth.scopes.includes("admin");
      const profile = cfg.profile ?? {};
      return json(res, 200, {
        profile: {
          name: profile.name ?? "",
          email: isAdmin ? (profile.email ?? "") : "",
          aboutMe: isAdmin ? (profile.aboutMe ?? "") : "",
          ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
        },
      });
    }

    if (method !== "PUT" && method !== "PATCH") {
      return json(res, 405, { error: "method not allowed" });
    }

    const raw = await readBody(req, 64 * 1024);
    const candidate = raw && typeof raw === "object" && !Array.isArray(raw) && "profile" in raw
      ? (raw as { profile?: unknown }).profile
      : raw;
    const parsed = profilePatchSchema.safeParse(candidate);
    if (!parsed.success) {
      return json(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid profile update" });
    }
    const patch = parsed.data;
    if (Object.keys(patch).length === 0) {
      return json(res, 400, { error: "nothing to save" });
    }

    if (personalChatsEnabled && owner) {
      const profile = userKeys.updateProfile(owner, patch, readAttachment);
      return json(res, 200, { profile });
    }

    if (auth.kind === "session" && !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only an admin can update the shared workspace profile." });
    }

    saveConfig({ profile: patch });
    Object.assign(cfg, loadConfig());
    const status = configStatus();
    broadcast({ kind: "config", ...status });
    return json(res, 200, { profile: status.profile });
  };
}
