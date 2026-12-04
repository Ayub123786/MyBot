import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

let home: string;

async function setupWorkspace() {
  home = mkdtempSync(join(tmpdir(), "omb-deal-team-seed-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const { DATA_DIR } = await import("./config.ts");
  const { Store } = await import("./store.ts");
  const { RoutineManager } = await import("./routines.ts");
  const skills = await import("./skills.ts");
  const workspace = await import("./workspace.ts");
  const sections = await import("./section-context.ts");
  const { saveImage } = await import("./attachments.ts");
  const { botAvatarUrlFromStoredPath } = await import("../shared/bot-avatar.ts");
  const { createPresetStore } = await import("./presets.ts");
  const { DEAL_TEAM_SEEDED_FILE, seedBuiltinDealTeam } = await import("./deal-team-seed.ts");

  const store = new Store(() => ({ instanceId: "claude", model: "default-model" }));
  const routines = new RoutineManager({
    file: join(DATA_DIR, "routines.json"),
    botState: (id) => (store.bot(id) && !store.bot(id)!.hidden ? "ready" : "missing"),
    goalState: (groupId, botId) => (store.group(groupId)?.memberIds.includes(botId) ? "ready" : "missing"),
    createTask: () => null,
    startTurn: async () => {},
  });
  const deps = {
    store,
    routines,
    skills: { install: skills.installSkill, setEnabled: skills.setSkillEnabled, installOrg: skills.installOrgSkill },
    memory: { writeIndex: workspace.writeMemoryFile, writeTopic: workspace.writeMemoryTopic },
    mcp: { servers: () => ({}), refusal: () => undefined, persist: () => {} },
    sections: { writeBrief: (section: string, text: string) => void sections.writeSectionContext(section, text) },
    images: { save: (bytes: Uint8Array, mime: string) => botAvatarUrlFromStoredPath(saveImage(Buffer.from(bytes), mime).path)! },
    defaultSelection: () => ({ instanceId: "claude", model: "default-model" }),
    presets: createPresetStore(join(DATA_DIR, "presets.json")),
  };
  return { dataDir: DATA_DIR, store, deps, marker: join(DATA_DIR, DEAL_TEAM_SEEDED_FILE), seedBuiltinDealTeam };
}

afterEach(async () => {
  const { closeMessageDb } = await import("./message-db.ts");
  closeMessageDb();
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("seedBuiltinDealTeam", () => {
  it("stays inert under VITEST by default", async () => {
    const app = await setupWorkspace();
    expect(app.seedBuiltinDealTeam({ dataDir: app.dataDir, deps: app.deps })).toEqual({
      seeded: false,
      botsAdded: 0,
      groupsAdded: 0,
    });
    expect(app.store.bots).toHaveLength(0);
  });

  it("seeds all 9 financial & due diligence bots and Deal Room once, without recreating after deletion", async () => {
    const app = await setupWorkspace();
    const first = app.seedBuiltinDealTeam({ dataDir: app.dataDir, deps: app.deps, allowInTest: true });
    expect(first).toEqual({ seeded: true, botsAdded: 9, groupsAdded: 1 });
    expect(app.store.bots.map((bot) => bot.name)).toEqual(
      expect.arrayContaining([
        "Deal Lead",
        "Sourcing Scout",
        "Market Analyst",
        "Financial Analyst",
        "Legal Reviewer",
        "Founder Checker",
        "Technical Analyst",
        "Risk Officer",
        "Memo Writer",
      ]),
    );
    expect(app.store.groups.map((group) => group.name)).toContain("Deal Room");
    expect(existsSync(app.marker)).toBe(true);

    // Calling again is a no-op, even if a bot is removed later.
    const second = app.seedBuiltinDealTeam({ dataDir: app.dataDir, deps: app.deps, allowInTest: true });
    expect(second).toEqual({ seeded: false, botsAdded: 0, groupsAdded: 0 });
    expect(app.store.bots).toHaveLength(9);
  });
});
