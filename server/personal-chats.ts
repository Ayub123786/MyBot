import { memberAudience, roomAudience, type Audience } from "./audience.ts";
import type { ThreadAudiences, Viewer } from "./bot-visibility.ts";
import type { ModelCatalog, ModelSelection } from "./contracts.ts";
import { personKey } from "./person-key.ts";
import { userKeyOwner, type PersonalKeyProvider, type UserKeyStore, type UserProfileView } from "./user-keys.ts";
import type { RequestAuth } from "./request-auth.ts";

const KEY = /^p_[\w-]{22}$/;

export interface PersonalChatDeps {
  starters: { get(threadId: string): string | undefined };
  messagesFor: (threadId: string) => ReadonlyArray<{ role?: string; sender?: { id?: string } }>;
  groupByThread: (threadId: string) => { id: string } | undefined;
  nobodyKey: string;
}

/** Normalized `p_...` key for an email-authenticated web user, or null for non-email / loopback callers. */
export function personalPersonKey(auth: RequestAuth): string | null {
  if (auth.kind !== "session") return null;
  if (!auth.session.email?.trim()) return null;
  return personKey({ id: "", email: auth.session.email });
}

/**
 * Resolves who owns a thread in multi-user web mode:
 * - explicit starter recorded in `thread-starters.json` wins
 * - otherwise inferred from the first user message's `sender.id` (protects existing DMs written before upgrade)
 * - unattributed pre-auth user messages resolve to `nobodyKey` so strangers never see them
 * - fresh threads with zero user messages return `undefined`
 */
export function personalThreadOwner(threadId: string, deps: Omit<PersonalChatDeps, "groupByThread">): string | undefined {
  const started = deps.starters.get(threadId);
  if (started) return started;
  const messages = deps.messagesFor(threadId);
  for (const message of messages) {
    if (message.role !== "user") continue;
    const senderId = message.sender?.id?.trim();
    if (senderId && KEY.test(senderId)) return senderId;
    return deps.nobodyKey;
  }
  return undefined;
}

export function personalAudiencesFor(viewer: Viewer, deps: PersonalChatDeps): ThreadAudiences | undefined {
  if (viewer.kind !== "member" || !viewer.email?.trim()) return undefined;
  const person = personKey({ id: "", email: viewer.email });
  const of = (threadId: string): Audience => {
    const group = deps.groupByThread(threadId);
    if (group) {
      const groupStarter = deps.starters.get(threadId);
      return groupStarter ? memberAudience(groupStarter) : roomAudience(group.id);
    }
    const owner = personalThreadOwner(threadId, deps);
    return owner ? memberAudience(owner) : "team";
  };
  return { of, person };
}

export interface ProjectedTaskLike {
  threadId: string;
  updatedAt?: number;
  createdAt?: number;
  archivedAt?: number;
  closedBy?: unknown;
  routineRunId?: unknown;
  openedBy?: unknown;
  modelSelection?: ModelSelection;
  followsBotModel?: boolean;
  private?: true;
}

export function ownPersonalTask<T extends ProjectedTaskLike>(
  tasks: ReadonlyArray<T> | undefined,
  person: string,
  ownerOf: (threadId: string) => string | undefined,
): { tasks: T[]; latest: T | undefined } {
  const owned = (tasks ?? [])
    .filter((task) => ownerOf(task.threadId) === person)
    .map((task) => ({ ...task, private: true as const }));
  const open = owned.filter((task) => !task.routineRunId && !task.openedBy && !task.archivedAt && !task.closedBy);
  const latest = [...open].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))[0];
  return { tasks: owned, latest };
}

/** Filters deals when personal web isolation is enabled; loopback/non-isolated sessions keep full access. */
export function canAccessDeal(
  deal: { owner?: string; id?: string },
  owner: string | null,
  isAdmin: boolean,
  isolateDeals: boolean,
): boolean {
  if (!isolateDeals || !owner) return true;
  if (deal.owner) return deal.owner === owner;
  return deal.id === "demo-apexflow-ai" || isAdmin;
}

export function resolvePersonalThreadSend(
  auth: RequestAuth,
  bot: { id: string; threadId: string; tasks?: ReadonlyArray<ProjectedTaskLike> },
  threadId: string,
  deps: Omit<PersonalChatDeps, "groupByThread"> & {
    enabled: boolean;
    starters: { get(threadId: string): string | undefined; set(threadId: string, person: string | undefined): void };
    createTask(botId: string): { threadId: string } | null;
  },
): { ok: true; threadId: string } | { ok: false; status: number; error: string } {
  if (!deps.enabled) return { ok: true, threadId };
  const person = personalPersonKey(auth);
  if (!person) return { ok: true, threadId };
  const owner = personalThreadOwner(threadId, deps);
  if (!owner) {
    deps.starters.set(threadId, person);
    return { ok: true, threadId };
  }
  if (owner === person) return { ok: true, threadId };
  if (threadId === bot.threadId) {
    const existing = ownPersonalTask(bot.tasks, person, (id) => personalThreadOwner(id, deps)).latest;
    if (existing) return { ok: true, threadId: existing.threadId };
    const created = deps.createTask(bot.id);
    if (created) {
      deps.starters.set(created.threadId, person);
      return { ok: true, threadId: created.threadId };
    }
  }
  return { ok: false, status: 403, error: "You can only message your own conversations." };
}

export interface PersonalModelLookup {
  enabled: boolean;
  ownerForSender(sender?: { id?: string } | null): string | null;
  projectInstances<T extends { instanceId: string; driverKind?: string; snapshot?: unknown; url?: string }>(owner: string | null, instances: T[]): T[];
  resolveBotModel(owner: string | null, botId: string, instances: ReadonlyArray<{ instanceId: string; driverKind?: string; models?: ModelCatalog; snapshot?: unknown; url?: string }>): ModelSelection;
  profileForOwner?(owner: string | null): UserProfileView | undefined;
  starters: { get(threadId: string): string | undefined };
  messagesFor: (threadId: string) => ReadonlyArray<{ role?: string; kind?: string; text?: string; sender?: { id?: string } }>;
  activeLeaf?: (threadId: string) => string | null;
  nobodyKey: string;
  instances: () => ReadonlyArray<{ instanceId: string; driverKind?: string; models?: ModelCatalog; snapshot?: unknown; url?: string }>;
}

export function personalSseOwner(enabled: boolean, auth: RequestAuth): string | null {
  return enabled ? userKeyOwner(auth) : null;
}

function ownerPersonKey(owner: string): string | null {
  return owner.startsWith("email:") ? personKey({ id: "", email: owner.slice("email:".length) }) : null;
}

export function personalRoomOwner(
  threadId: string,
  sender: { id?: string } | undefined,
  deps: Pick<PersonalModelLookup, "enabled" | "ownerForSender" | "starters" | "messagesFor" | "nobodyKey">,
): string | null {
  if (!deps.enabled) return deps.ownerForSender(sender);
  const direct = deps.ownerForSender(sender);
  if (direct) return direct;
  const messages = deps.messagesFor(threadId);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && (message.kind === undefined || message.kind === "text") && message.text) {
      const fromMessage = deps.ownerForSender(message.sender);
      if (fromMessage) return fromMessage;
    }
  }
  const starterKey = personalThreadOwner(threadId, deps);
  return starterKey ? deps.ownerForSender({ id: starterKey }) : null;
}

export function personalRoomModel(
  botId: string,
  threadId: string,
  fallbackSelection: ModelSelection,
  deps: PersonalModelLookup,
  sender?: { id?: string },
): ModelSelection {
  if (!deps.enabled) return fallbackSelection;
  const owner = personalRoomOwner(threadId, sender, deps);
  if (!owner) return fallbackSelection;
  return deps.resolveBotModel(owner, botId, deps.instances());
}

export function personalSseFrame(
  seq: number,
  streamId: string,
  payload: Record<string, unknown>,
  owner: string | null | undefined,
  deps: PersonalModelLookup,
): string | null {
  if (!deps.enabled || !owner) return null;
  if (payload.kind === "config") {
    const profile = deps.profileForOwner?.(owner);
    if (!profile) return null;
    return `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...payload, profile, seq })}\n\n`;
  }
  if (payload.kind !== "bot") return null;
  const bot = payload.bot as (ProjectedTaskLike & {
    id?: string;
    threadId?: string;
    mainThreadId?: string;
    modelSelection?: ModelSelection;
    tasks?: ProjectedTaskLike[];
    messages?: unknown[];
  }) | undefined;
  if (!bot?.id) return null;
  const personalModel = deps.resolveBotModel(owner, bot.id, deps.instances());
  const person = ownerPersonKey(owner);
  const rawTasks = Array.isArray(bot.tasks) ? bot.tasks : undefined;
  const ownerOf = (tid: string) => personalThreadOwner(tid, deps);
  const own = person && rawTasks ? ownPersonalTask(rawTasks, person, ownerOf) : null;
  const tasks = own
    ? own.tasks.map((task) => task.followsBotModel !== false ? { ...task, modelSelection: personalModel, followsBotModel: true } : task)
    : rawTasks;
  const mainOwner = person && bot.threadId ? ownerOf(bot.threadId) : undefined;
  const foreignMain = Boolean(person && mainOwner && mainOwner !== person);
  const wrongMessages = Array.isArray(bot.messages) && (own?.latest ? own.latest.threadId !== bot.threadId : foreignMain);
  const projected = {
    ...bot,
    modelSelection: personalModel,
    ...(tasks !== undefined ? { tasks } : {}),
    ...(own?.latest ? { threadId: own.latest.threadId, mainThreadId: own.latest.threadId } : { mainThreadId: undefined }),
    ...(wrongMessages
      ? own?.latest
        ? (() => {
            const ownMsgs = deps.messagesFor(own.latest.threadId);
            const slice = ownMsgs.slice(-50);
            const leaf = deps.activeLeaf ? deps.activeLeaf(own.latest.threadId) : ((slice.at(-1) as { id?: string } | undefined)?.id ?? null);
            return { messages: slice, activeLeafId: leaf, hasMore: ownMsgs.length > slice.length };
          })()
        : { messages: [], activeLeafId: null, hasMore: false, busy: false, runningTurnId: undefined, lastError: undefined }
      : {}),
  };
  return `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...payload, bot: projected, seq })}\n\n`;
}

export function personalTurnModel(
  botId: string,
  threadId: string,
  taskModel: ModelSelection | undefined,
  fallbackSelection: ModelSelection,
  deps: PersonalModelLookup,
): ModelSelection {
  if (!deps.enabled) return taskModel ?? fallbackSelection;
  const senderKey = personalThreadOwner(threadId, deps);
  const owner = senderKey ? deps.ownerForSender({ id: senderKey }) : null;
  if (!owner) {
    return senderKey ? { instanceId: "", model: "" } : (taskModel ?? fallbackSelection);
  }
  const all = deps.instances();
  if (taskModel) {
    const projected = deps.projectInstances(owner, [...all]);
    const target = projected.find((inst) => inst.instanceId === taskModel.instanceId);
    const snap = target?.snapshot as { state?: unknown; authenticated?: unknown } | undefined;
    if (snap?.state === "available" && snap.authenticated !== false) return taskModel;
  }
  return deps.resolveBotModel(owner, botId, all);
}

export function createPersonalModelHelpers(deps: {
  enabled: boolean;
  userKeys: UserKeyStore;
  fetchPersonalCatalog: (input: { provider: PersonalKeyProvider; key: string; url: string }) => Promise<ModelCatalog | null>;
  readCompatBaseUrl: () => string;
  describeInstances: () => Promise<ReadonlyArray<{ instanceId: string; driverKind?: string; models?: ModelCatalog; snapshot?: unknown; url?: string }>>;
  liveInstances: () => ReadonlyArray<{ instanceId: string; driverKind?: string; models?: ModelCatalog; snapshot?: unknown; url?: string }>;
  starters: { get(threadId: string): string | undefined };
  messagesFor: (threadId: string) => ReadonlyArray<{ role?: string; sender?: { id?: string } }>;
  activeLeaf?: (threadId: string) => string | null;
  nobodyKey: () => string;
}) {
  const resolveForAuth = async (auth: RequestAuth) => {
    const owner = userKeyOwner(auth);
    const raw = deps.liveInstances();
    const projected = owner ? deps.userKeys.projectInstances(owner, raw) : raw;
    return (botId: string) => deps.userKeys.resolveBotModel(owner, botId, projected);
  };
  const setPersonalBotModel = (auth: RequestAuth, botId: string, selection: ModelSelection) => {
    const owner = userKeyOwner(auth);
    if (owner) deps.userKeys.setBotModel(owner, botId, selection);
  };
  const profileForThread = <T extends { name?: string; email?: string; aboutMe?: string } | undefined>(
    threadId: string,
    fallback: T,
  ): T | UserProfileView => {
    if (!deps.enabled) return fallback;
    const starterKey = personalThreadOwner(threadId, {
      starters: deps.starters,
      messagesFor: deps.messagesFor,
      nobodyKey: deps.nobodyKey(),
    });
    const owner = starterKey ? deps.userKeys.ownerForSender({ id: starterKey }) : null;
    return owner ? deps.userKeys.profileFor(owner) : ({ name: "", email: "", aboutMe: "" } as UserProfileView);
  };
  const turnLookup = (): PersonalModelLookup => ({
    enabled: deps.enabled,
    ownerForSender: (s) => deps.userKeys.ownerForSender(s),
    projectInstances: (o, list) => deps.userKeys.projectInstances(o, list),
    resolveBotModel: (o, b, list) => deps.userKeys.resolveBotModel(o, b, list),
    profileForOwner: (o) => deps.userKeys.profileFor(o),
    starters: deps.starters,
    messagesFor: deps.messagesFor,
    ...(deps.activeLeaf ? { activeLeaf: deps.activeLeaf } : {}),
    nobodyKey: deps.nobodyKey(),
    instances: deps.liveInstances,
  });
  return { resolveForAuth, setPersonalBotModel, turnLookup, profileForThread };
}

export async function resolvePersonalBotDefaults<T extends { profile?: { modelSelection?: unknown } }>(
  enabled: boolean,
  auth: RequestAuth,
  rawDefaults: T,
  resolveForAuth: (auth: RequestAuth) => Promise<(botId: string) => ModelSelection>,
  defaultSelection: () => Promise<ModelSelection>,
): Promise<{ defaults: T; modelSelection: ModelSelection }> {
  const defaults = structuredClone(rawDefaults);
  if (enabled && userKeyOwner(auth)) {
    if (defaults.profile) delete defaults.profile.modelSelection;
    return { defaults, modelSelection: (await resolveForAuth(auth))("") };
  }
  return { defaults, modelSelection: await defaultSelection() };
}
