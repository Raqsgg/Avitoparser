import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getZenExecutableCandidates, resolveZenExecutable } from "../src/transport/zen-bidi.js";

function resolveRepoRoot(): string {
  const fromUrl = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  return fromUrl;
}

test("getZenExecutableCandidates and resolveZenExecutable prefer runtime/zen/zen.exe when present", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zen-portable-"));
  const runtimeZen = path.join(tmpDir, "runtime", "zen", "zen.exe");
  await fs.mkdir(path.dirname(runtimeZen), { recursive: true });
  await fs.writeFile(runtimeZen, "stub", "utf8");

  const candidates = getZenExecutableCandidates(tmpDir);
  assert.equal(candidates[0], runtimeZen);

  const prevCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    const resolved = await resolveZenExecutable();
    assert.equal(resolved, runtimeZen);
  } finally {
    process.chdir(prevCwd);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("portable PowerShell scripts parse cleanly in Windows PowerShell 5.1 and .ps1 files carry UTF-8 BOM", async () => {
  const repoRoot = resolveRepoRoot();
  const psScripts = [
    path.join(repoRoot, "tools", "build_portable_zip.ps1"),
    path.join(repoRoot, "tools", "portable", "scripts", "setup.ps1"),
    path.join(repoRoot, "tools", "portable", "scripts", "start-bot.ps1"),
  ];
  const cmdScripts = [
    path.join(repoRoot, "tools", "portable", "setup.cmd"),
    path.join(repoRoot, "tools", "portable", "start-bot.cmd"),
  ];

  for (const scriptPath of psScripts) {
    const raw = await fs.readFile(scriptPath);
    assert.ok(
      raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
      `${scriptPath} must have UTF-8 BOM for Windows PowerShell 5.1`,
    );
  }

  for (const cmdPath of cmdScripts) {
    const raw = await fs.readFile(cmdPath);
    assert.ok(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), `${cmdPath} must not have BOM`);
    for (const byte of raw) {
      assert.ok(byte <= 0x7f, `${cmdPath} must be pure ASCII`);
    }
  }

  const checkCommand = [
    "$errors = $null; $tokens = $null;",
    psScripts
      .map(
        (p) =>
          `[void][System.Management.Automation.Language.Parser]::ParseFile('${p.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { throw ($errors | Out-String) };`,
      )
      .join(" "),
  ].join(" ");

  execFileSync("powershell.exe", ["-NoProfile", "-Command", checkCommand], { encoding: "utf8" });
});

test("build_portable_zip.ps1 builds a clean portable ZIP with all required files and zero leaked secrets", async () => {
  const repoRoot = resolveRepoRoot();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-zip-test-"));
  const outZip = path.join(tmpDir, "PulseMonitor-portable.zip");
  const extractDir = path.join(tmpDir, "extracted");

  try {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(repoRoot, "tools", "build_portable_zip.ps1"),
        "-SkipBuild",
        "-ExcludeStartVideo",
        "-OutputPath",
        outZip,
      ],
      { encoding: "utf8" },
    );

    const listCmd = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem;",
      `$zip = [System.IO.Compression.ZipFile]::OpenRead('${outZip.replace(/'/g, "''")}');`,
      "try { $zip.Entries | ForEach-Object { $_.FullName } } finally { $zip.Dispose() }",
    ].join(" ");
    const entriesRaw = execFileSync("powershell.exe", ["-NoProfile", "-Command", listCmd], { encoding: "utf8" });
    const entries = entriesRaw
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\\/g, "/"))
      .filter(Boolean);

    const required = [
      "PulseMonitor/dist/cli.js",
      "PulseMonitor/package.json",
      "PulseMonitor/package-lock.json",
      "PulseMonitor/.env.example",
      "PulseMonitor/db/migrations/001_init.sql",
      "PulseMonitor/setup.cmd",
      "PulseMonitor/start-bot.cmd",
      "PulseMonitor/README_START.txt",
      "PulseMonitor/scripts/setup.ps1",
      "PulseMonitor/scripts/start-bot.ps1",
    ];
    for (const req of required) {
      assert.ok(entries.includes(req), `ZIP missing required entry: ${req}`);
    }

    for (const entry of entries) {
      const lower = entry.toLowerCase();
      assert.ok(!lower.endsWith("/.env"), `Secret .env leaked: ${entry}`);
      assert.ok(!lower.includes(".sqlite3"), `SQLite DB leaked: ${entry}`);
      assert.ok(!lower.endsWith(".dat"), `.dat leaked: ${entry}`);
      assert.ok(!lower.endsWith(".log"), `.log leaked: ${entry}`);
      assert.ok(!lower.endsWith(".py"), `Legacy .py leaked: ${entry}`);
      assert.ok(!lower.startsWith("pulsemonitor/data/"), `data/ leaked: ${entry}`);
      assert.ok(!lower.startsWith("pulsemonitor/logs/"), `logs/ leaked: ${entry}`);
      assert.ok(!lower.startsWith("pulsemonitor/node_modules/"), `node_modules/ leaked: ${entry}`);
    }

    const extractCmd = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem;",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${outZip.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}');`,
    ].join(" ");
    execFileSync("powershell.exe", ["-NoProfile", "-Command", extractCmd], { encoding: "utf8" });

    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(extractDir, "PulseMonitor", "scripts", "setup.ps1"),
        "-CheckOnly",
        "-NoPause",
      ],
      { encoding: "utf8" },
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
