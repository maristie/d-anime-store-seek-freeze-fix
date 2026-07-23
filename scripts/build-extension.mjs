#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import AdmZip from "adm-zip";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expectedAddonName = "__MSG_extensionName__";
const expectedAddonDescription = "__MSG_extensionDescription__";
const expectedDefaultLocale = "ja";
const expectedDeveloperName = "maristie";
const expectedHomepage = "https://github.com/maristie/d-anime-store-seek-freeze-fix";
const expectedAddonId = "{f84354d0-0970-4bfa-aa0a-f28787971a4c}";
const expectedPackageName = "d-anime-store-seek-freeze-fix";
const expectedWebExtVersion = "10.5.0";
const expectedRuntimeEntries = [
  "LICENSE",
  "_locales/en/messages.json",
  "_locales/ja/messages.json",
  "icons/accurate-seek-128.png",
  "icons/accurate-seek-16.png",
  "icons/accurate-seek-32.png",
  "icons/accurate-seek-48.png",
  "icons/accurate-seek-64.png",
  "icons/accurate-seek-96.png",
  "icons/accurate-seek.svg",
  "manifest.json",
  "rap-fix.js",
];

function parseArgs(argv) {
  let output = "dist/d-anime-store-seek-freeze-fix.xpi";
  let outputSpecified = false;
  let lintOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--output" && index + 1 < argv.length) {
      output = argv[index + 1];
      outputSpecified = true;
      index += 1;
    } else if (argument.startsWith("--output=")) {
      output = argument.slice("--output=".length);
      outputSpecified = true;
    } else if (argument === "--lint-only") {
      lintOnly = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${argument}`);
    }
  }
  if (!output.toLowerCase().endsWith(".xpi")) {
    throw new Error("Package output must end in .xpi");
  }
  if (lintOnly && outputSpecified) {
    throw new Error("--lint-only cannot be combined with --output");
  }
  return { lintOnly, output: path.resolve(root, output) };
}

function readJson(filename) {
  return JSON.parse(readFileSync(filename, "utf8"));
}

function cleanEnvironment(environment = process.env) {
  const clean = { ...environment };
  for (const key of Object.keys(clean)) {
    if (key.toUpperCase().startsWith("WEB_EXT_")) delete clean[key];
  }
  return clean;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${options.label || command} failed with exit code ${result.status}`);
  }
  return result;
}

function localWebExt() {
  return path.join(
    root,
    "node_modules",
    "web-ext",
    "bin",
    "web-ext.js",
  );
}

function runWebExt(args, options) {
  return run(process.execPath, [localWebExt(), ...args], options);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]),
    );
  }
  return value;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

const options = parseArgs(process.argv.slice(2));
const output = options.output;
const manifestPath = path.join(root, "extension", "manifest.json");
const sourcePath = path.join(root, "extension", "rap-fix.js");
const manifest = readJson(manifestPath);
const packageJson = readJson(path.join(root, "package.json"));
const packageLock = readJson(path.join(root, "package-lock.json"));
const addonId = manifest.browser_specific_settings?.gecko?.id;
const declaredWebExtVersion = packageJson.devDependencies?.["web-ext"];
const lockedWebExtVersion = packageLock.packages?.["node_modules/web-ext"]?.version;

if (manifest.name !== expectedAddonName ||
    manifest.description !== expectedAddonDescription ||
    manifest.default_locale !== expectedDefaultLocale ||
    manifest.developer?.name !== expectedDeveloperName ||
    manifest.developer?.url !== expectedHomepage) {
  throw new Error("Unexpected extension localization metadata");
}
if (addonId !== expectedAddonId) {
  throw new Error(`Unexpected extension ID: ${addonId || "missing"}`);
}
if (packageJson.name !== expectedPackageName || packageLock.name !== expectedPackageName ||
    packageLock.packages?.[""]?.name !== expectedPackageName) {
  throw new Error("Public package name is inconsistent");
}
if (!manifest.version || declaredWebExtVersion !== expectedWebExtVersion ||
    lockedWebExtVersion !== expectedWebExtVersion) {
  throw new Error("Manifest version or pinned web-ext version is invalid");
}

const environment = cleanEnvironment();
const versionResult = runWebExt(["--version"], {
  cwd: root,
  env: environment,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
  label: "web-ext version check",
});
if (String(versionResult.stdout || "").trim() !== expectedWebExtVersion) {
  throw new Error(`Installed web-ext must be ${expectedWebExtVersion}`);
}

let archive;
if (options.lintOnly) {
  runWebExt([
    "lint",
    "--no-config-discovery",
    "--config=package.json",
  ], {
    cwd: root,
    env: { ...environment, NO_UPDATE_NOTIFIER: "1" },
    stdio: "inherit",
    label: "web-ext lint",
  });
  console.log("web-ext lint passed.");
} else {
  mkdirSync(path.dirname(output), { recursive: true });
  const stagingParent = path.join(root, "dist");
  mkdirSync(stagingParent, { recursive: true });
  const stagingRoot = mkdtempSync(path.join(stagingParent, ".package-source-"));
  const stagingSource = path.join(stagingRoot, "extension");
  try {
    cpSync(path.join(root, "extension"), stagingSource, { recursive: true });
    copyFileSync(path.join(root, "LICENSE"), path.join(stagingSource, "LICENSE"));
    runWebExt([
      "build",
      "--no-config-discovery",
      "--config=package.json",
      `--source-dir=${stagingSource}`,
      `--artifacts-dir=${path.dirname(output)}`,
      `--filename=${path.basename(output)}`,
      "--overwrite-dest",
    ], {
      cwd: root,
      env: { ...environment, NO_UPDATE_NOTIFIER: "1" },
      stdio: "inherit",
      label: "web-ext build",
    });
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }

  try {
    archive = new AdmZip(output);
    if (!archive.test()) throw new Error("archive integrity test failed");
  } catch (error) {
    throw new Error(`XPI integrity check failed: ${error?.message || error}`);
  }
  const entries = archive.getEntries()
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.entryName)
    .sort();
  if (JSON.stringify(entries) !== JSON.stringify(expectedRuntimeEntries)) {
    throw new Error(`Unexpected XPI entries: ${entries.join(", ") || "none"}`);
  }

  const packagedManifest = readJsonFromXpi("manifest.json");
  if (JSON.stringify(canonicalJson(packagedManifest)) !==
      JSON.stringify(canonicalJson(manifest))) {
    throw new Error("Packaged manifest does not match extension/manifest.json");
  }
  for (const localeEntry of [
    "_locales/en/messages.json",
    "_locales/ja/messages.json",
  ]) {
    const packagedLocale = readFromXpi(localeEntry);
    if (sha256(packagedLocale) !==
        sha256(readFileSync(path.join(root, "extension", localeEntry)))) {
      throw new Error(`Packaged ${localeEntry} does not match the working-tree source`);
    }
  }
  const packagedSource = readFromXpi("rap-fix.js");
  if (sha256(packagedSource) !== sha256(readFileSync(sourcePath))) {
    throw new Error("Packaged rap-fix.js does not match the working-tree source");
  }
  for (const iconEntry of expectedRuntimeEntries.filter((entry) => entry.startsWith("icons/"))) {
    const packagedIcon = readFromXpi(iconEntry);
    if (sha256(packagedIcon) !==
        sha256(readFileSync(path.join(root, "extension", iconEntry)))) {
      throw new Error(`Packaged ${iconEntry} does not match the working-tree source`);
    }
  }
  const packagedLicense = readFromXpi("LICENSE");
  if (sha256(packagedLicense) !== sha256(readFileSync(path.join(root, "LICENSE")))) {
    throw new Error("Packaged LICENSE does not match the working-tree license");
  }

  console.log(`Built unsigned XPI: ${output}`);
  console.log(`SHA-256: ${sha256(readFileSync(output))}`);
}

function readFromXpi(entry) {
  const archiveEntry = archive.getEntry(entry);
  const value = archiveEntry && !archiveEntry.isDirectory
    ? archive.readFile(archiveEntry)
    : null;
  if (!Buffer.isBuffer(value)) throw new Error(`XPI entry is missing: ${entry}`);
  return value;
}

function readJsonFromXpi(entry) {
  return JSON.parse(Buffer.from(readFromXpi(entry)).toString("utf8"));
}
