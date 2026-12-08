import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { importPackageDocument, type PackageImportDeps } from "./package-import.ts";
import { getBuiltinDealTeamPackage } from "./team-library.ts";

export const DEAL_TEAM_SEEDED_FILE = "deal-team-seeded.json";

export interface SeedDealTeamOptions {
  dataDir: string;
  deps: PackageImportDeps;
  log?: (line: string) => void;
  /** Allows unit tests to exercise seeding while VITEST is defined. */
  allowInTest?: boolean;
}

export interface SeedDealTeamResult {
  seeded: boolean;
  botsAdded: number;
  groupsAdded: number;
}

function safeRealpath(target: string): string {
  let current = resolve(target);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(target);
    suffix.unshift(current.slice(parent.length).replace(/^[/\\]+/, ""));
    current = parent;
  }
  try {
    return suffix.length ? join(realpathSync(current), ...suffix) : realpathSync(current);
  } catch {
    return resolve(target);
  }
}

function isIsolatedTestEnvironment(dataDir: string): boolean {
  if (process.env.VITEST || process.env.OMB_TEST_SEALED_PATH || process.env.OMB_TEST_INTERNAL_CAPABILITY_KEY) {
    return true;
  }
  const tempRoots = Array.from(new Set([resolve(tmpdir()), safeRealpath(tmpdir())]));
  const candidateDirs = Array.from(new Set([resolve(dataDir), safeRealpath(dataDir)]));
  for (const tempRoot of tempRoots) {
    for (const dir of candidateDirs) {
      if (dir === tempRoot || dir.startsWith(`${tempRoot}${sep}`)) {
        return true;
      }
    }
  }
  return Object.keys(process.env).some((key) => key.startsWith("FAKE_") || key.startsWith("OMB_TEST_"));
}

/** Seeds the 9 institutional finance and due-diligence Deal Team bots once per workspace. */
export function seedBuiltinDealTeam(options: SeedDealTeamOptions): SeedDealTeamResult {
  if (process.env.OMB_SEED_DEAL_TEAM === "0") {
    return { seeded: false, botsAdded: 0, groupsAdded: 0 };
  }
  if (!options.allowInTest && process.env.OMB_SEED_DEAL_TEAM !== "1" && isIsolatedTestEnvironment(options.dataDir)) {
    return { seeded: false, botsAdded: 0, groupsAdded: 0 };
  }

  const marker = join(options.dataDir, DEAL_TEAM_SEEDED_FILE);
  if (existsSync(marker)) {
    return { seeded: false, botsAdded: 0, groupsAdded: 0 };
  }

  const alreadyInstalled = options.deps.store.bots.some(
    (bot) => bot.installedPackage?.id === "deal-team",
  );
  if (alreadyInstalled) {
    recordSeedMarker(options.dataDir, marker, { existing: true });
    return { seeded: false, botsAdded: 0, groupsAdded: 0 };
  }

  try {
    const pkg = getBuiltinDealTeamPackage();
    const result = importPackageDocument(pkg, { trust: "file", mode: "add" }, options.deps);
    const botsAdded = result.alreadyAdded ? 0 : result.bots.length;
    const groupsAdded = result.alreadyAdded ? 0 : result.groups.length;
    recordSeedMarker(options.dataDir, marker, { botsAdded, groupsAdded });
    if (botsAdded > 0) {
      options.log?.(`[deal-team] automatically added ${botsAdded} institutional diligence bots and ${groupsAdded} room(s)`);
    }
    return { seeded: botsAdded > 0, botsAdded, groupsAdded };
  } catch (error) {
    options.log?.(`[deal-team] automatic seeding skipped: ${error instanceof Error ? error.message : String(error)}`);
    return { seeded: false, botsAdded: 0, groupsAdded: 0 };
  }
}

function recordSeedMarker(dataDir: string, marker: string, payload: Record<string, unknown>): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(marker, `${JSON.stringify({ seededAt: new Date().toISOString(), ...payload })}\n`);
  } catch {
    // Non-fatal: alreadyInstalled check prevents duplicate imports if marker cannot be written.
  }
}
