// Stage the Windows CUA executable and native SDK outside ASAR.
import process from "node:process";
const reportCiFailure = (prefix, err) => {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  if (process.env.GITHUB_ACTIONS === "true") {
    console.error(`::error file=scripts/prepare-cua-win.mjs::${prefix}: ${msg.replace(/\r?\n/g, " | ")}`);
  }
};
process.on("uncaughtException", (err) => { reportCiFailure("prepare-cua-win uncaughtException", err); console.error(err); process.exit(1); });
process.on("unhandledRejection", (err) => { reportCiFailure("prepare-cua-win unhandledRejection", err); console.error(err); process.exit(1); });
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { createBackgroundExecutable } from "./cua-windows-background.mjs";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("prepare-cua-win requires Windows x64");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const stage = join(root, "dist-native", "cua-win32-x64");
const sdkEntry = fileURLToPath(import.meta.resolve("@trycua/cua-driver"));
const sdkRoot = realpathSync(join(dirname(sdkEntry), ".."));
const dependencyRoot = join(sdkRoot, "..", "..");
const sdkPackage = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
const expectedVersion = String(sdkPackage.version);

const release = {
  version: "0.28.2",
  file: "cua-driver-rs-0.28.2-windows-x86_64-binary.zip",
  sha256: "1f4bfceeab64cb7f56be7aad774c3dc2d2910d1427e4be1d79939c706e8029ba",
};

if (expectedVersion !== release.version) {
  throw new Error(
    `CUA SDK ${expectedVersion} has no pinned executable asset in prepare-cua-win.mjs; update the release checksum first`,
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function binaryVersionDetail(candidate, { retries = 0 } = {}) {
  if (!candidate || !existsSync(candidate)) {
    let dirEntries = [];
    try {
      if (candidate) dirEntries = await readdir(dirname(candidate));
    } catch {}
    return { version: null, reason: `missing binary at ${candidate}; dir=${JSON.stringify(dirEntries)}` };
  }
  let lastReason = "unknown";
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const { stdout, stderr } = await run(candidate, ["--version"], {
        timeout: 20_000,
        windowsHide: true,
        env: { ...process.env, CUA_DRIVER_RS_UPDATE_CHECK: "0", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0" },
      });
      const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
      const version = combined.match(/cua-driver\s+([\d.]+)/)?.[1] ?? null;
      if (version) return { version, reason: null };
      lastReason = `unexpected --version output stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      const signal = err && typeof err === "object" && "signal" in err ? String(err.signal) : "";
      const stdout = err && typeof err === "object" && "stdout" in err ? String(err.stdout) : "";
      const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr) : "";
      const msg = err instanceof Error ? err.message : String(err);
      lastReason = `code=${code} signal=${signal} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)} err=${msg}`;
      if (attempt < retries && (code === "EBUSY" || code === "EACCES" || code === "EPERM" || code === "UNKNOWN")) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  return { version: null, reason: lastReason };
}

async function binaryVersion(candidate) {
  return (await binaryVersionDetail(candidate)).version;
}

async function officialBinary() {
  const cache = join(root, "node_modules", ".cache", "openmausbot", `cua-driver-${release.version}-win`);
  const cachedBinary = join(cache, "cua-driver.exe");
  if ((await binaryVersion(cachedBinary)) === expectedVersion) return cachedBinary;

  await rm(cache, { recursive: true, force: true });
  await mkdir(cache, { recursive: true });
  const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${release.version}/${release.file}`;
  console.log(`Downloading CUA Driver ${release.version} from the official release…`);
  const response = await fetch(url, {
    headers: { "user-agent": "OpenMausBot-packager" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`CUA Driver download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== release.sha256) {
    throw new Error(`CUA Driver checksum mismatch: expected ${release.sha256}, got ${digest}`);
  }
  const archive = join(cache, release.file);
  await writeFile(archive, bytes);
  // Windows' own bsdtar reads zip archives reliably; PowerShell's Expand-Archive exits 0 on windows-2025 while extracting nothing.
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  await run(tar, ["-xf", archive, "-C", cache], {
    timeout: 120_000,
    windowsHide: true,
  });
  const check = await binaryVersionDetail(cachedBinary, { retries: 4 });
  if (check.version !== expectedVersion) {
    throw new Error(
      `downloaded CUA Driver does not report version ${expectedVersion} (got ${check.version ?? "none"}; ${check.reason})`,
    );
  }
  return cachedBinary;
}

let binary;
if (process.env.CUA_DRIVER_PATH) {
  const suppliedVersion = await binaryVersion(process.env.CUA_DRIVER_PATH);
  if (suppliedVersion !== expectedVersion) {
    throw new Error(
      `CUA_DRIVER_PATH must point to cua-driver ${expectedVersion}; found ${suppliedVersion ?? "an unreadable binary"}`,
    );
  }
  binary = process.env.CUA_DRIVER_PATH;
} else {
  const nativePackage = join(dependencyRoot, "@trycua", "cua-driver-win32-x64-msvc");
  if (!existsSync(nativePackage)) {
    throw new Error(
      `required CUA win32-x64 native package is missing — is pnpm.supportedArchitectures.cpu set in package.json?`,
    );
  }
  const candidate = join(realpathSync(nativePackage), "cua_driver.exe");
  if (!existsSync(candidate)) {
    binary = await officialBinary();
  } else {
    binary = candidate;
  }
}

if ((await binaryVersion(binary)) !== expectedVersion) {
  throw new Error(`CUA executable must match SDK ${expectedVersion}`);
}
const details = await stat(binary);
if (!details.isFile()) {
  throw new Error(`cua-driver is not a file: ${binary}`);
}

await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await copyFile(binary, join(stage, "cua-driver.exe"));
await writeFile(join(stage, "cua-driver-background.exe"), createBackgroundExecutable(await readFile(binary)));

const nativeDir = join(stage, "cua-sdk", "native");
const winNativePackage = join(dependencyRoot, "@trycua", "cua-driver-win32-x64-msvc");
if (!existsSync(winNativePackage)) {
  throw new Error(
    `required CUA win32-x64 native package is missing`,
  );
}
await mkdir(nativeDir, { recursive: true });
await Promise.all([
  copyFile(join(realpathSync(winNativePackage), "cua_driver_sdk.dll"), join(nativeDir, "cua_driver_sdk.dll")),
  copyFile(join(realpathSync(winNativePackage), "cua_driver_node_runtime.node"), join(nativeDir, "cua_driver_node_runtime.node")),
]);

const bundle = join(stage, "cua-sdk", "cua-sdk.mjs");
await build({
  stdin: {
    contents: [
      'export { EmbeddedCuaDriverHost } from "@trycua/cua-driver/embedded";',
    ].join("\n"),
    resolveDir: root,
    sourcefile: "openmausbot-cua-entry.mjs",
    loader: "js",
  },
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  banner: {
    js: 'import { createRequire as __openmausbotCreateRequire } from "node:module"; const require = __openmausbotCreateRequire(import.meta.url);',
  },
  outfile: bundle,
  logLevel: "silent",
});
// The SDK resolves its native library through @ubjs at runtime; the bundled
// resolver is patched so OPENMAUSBOT_CUA_SDK_LIBRARY (the staged DLL) wins over
// node_modules lookups that do not exist in the packaged app.
const bundledSource = await readFile(bundle, "utf8");
const resolverPattern = /function resolveLibPath\d*\(opts\) \{/g;
const resolvers = bundledSource.match(resolverPattern) ?? [];
if (resolvers.length !== 1) {
  throw new Error("could not patch the bundled CUA native-library resolver");
}
await writeFile(
  bundle,
  bundledSource.replace(
    resolverPattern,
    `${resolvers[0]}\n      if (process.env.OPENMAUSBOT_CUA_SDK_LIBRARY) return resolveOverride(opts.crateName, process.env.OPENMAUSBOT_CUA_SDK_LIBRARY);`,
  ),
);

console.log(`Staged CUA for win32-x64 from ${binary}`);
