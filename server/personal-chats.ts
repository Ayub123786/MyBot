import { memberAudience, roomAudience, type Audience } from "./audience.ts";
import type { ThreadAudiences, Viewer } from "./bot-visibility.ts";
import { personKey } from "./person-key.ts";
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
