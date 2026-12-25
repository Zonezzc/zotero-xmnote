import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const BUILD_DIR = path.join(ROOT, ".scaffold", "build");
const FORBIDDEN_HONORIFIC = "\u4e3b\u4eba";
const pkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

function fail(msg) {
  console.error(`[verify-package] FAIL: ${msg}`);
  process.exitCode = 1;
}

function findXpi() {
  if (!fs.existsSync(BUILD_DIR)) {
    throw new Error(`Build directory not found: ${BUILD_DIR}`);
  }
  const files = fs
    .readdirSync(BUILD_DIR)
    .filter((name) => name.endsWith(".xpi"))
    .map((name) => path.join(BUILD_DIR, name));
  if (files.length === 0) {
    throw new Error(`No .xpi artifact found in ${BUILD_DIR}`);
  }
  return files[0];
}

function readZipEntries(xpiPath) {
  const output = execFileSync("unzip", ["-Z1", xpiPath], {
    encoding: "utf8",
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function readZipFile(xpiPath, entry) {
  return execFileSync("unzip", ["-p", xpiPath, entry], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function verifyFtlHasLabelAttribute(ftlContent, key, localeLabel) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryPattern = new RegExp(
    `^${escaped}[ \\t]*=[ \\t]*(.*)(?:\\r?\\n[ \\t]+\\..*)*`,
    "m",
  );
  const match = ftlContent.match(entryPattern);
  if (!match) {
    fail(`${localeLabel} missing Fluent key for XUL control: ${key}`);
    return;
  }
  const bareValue = (match[1] ?? "").trim();
  if (bareValue.length > 0) {
    fail(
      `${localeLabel} key "${key}" must use .label attribute, not a bare value`,
    );
  }
  if (!/^[ \t]+\.label\s*=\s*\S/m.test(match[0])) {
    fail(`${localeLabel} key "${key}" is missing a non-empty .label attribute`);
  }
}

function main() {
  const xpiPath = findXpi();
  const stat = fs.statSync(xpiPath);
  const entries = readZipEntries(xpiPath);
  const entrySet = new Set(entries);

  const requiredEntries = [
    "manifest.json",
    "bootstrap.js",
    "prefs.js",
    `content/scripts/${pkg.config.addonRef}.js`,
    "content/preferences.xhtml",
    "content/preferences.js",
    "content/icons/favicon.png",
    "content/icons/favicon@0.5x.png",
    `locale/zh-CN/${pkg.config.addonRef}-xmnote.ftl`,
    `locale/en-US/${pkg.config.addonRef}-xmnote.ftl`,
  ];

  for (const req of requiredEntries) {
    if (!entrySet.has(req)) {
      fail(`Missing required .xpi entry: ${req}`);
    }
  }

  const forbiddenEntries = [
    "content/zoteroPane.css",
    `locale/zh-CN/${pkg.config.addonRef}-addon.ftl`,
    `locale/zh-CN/${pkg.config.addonRef}-mainWindow.ftl`,
    `locale/zh-CN/${pkg.config.addonRef}-preferences.ftl`,
    `locale/en-US/${pkg.config.addonRef}-addon.ftl`,
    `locale/en-US/${pkg.config.addonRef}-mainWindow.ftl`,
    `locale/en-US/${pkg.config.addonRef}-preferences.ftl`,
  ];

  for (const forbidden of forbiddenEntries) {
    if (entrySet.has(forbidden)) {
      fail(`Obsolete v1 entry still present in .xpi: ${forbidden}`);
    }
  }

  // Verify manifest.json
  const manifest = JSON.parse(readZipFile(xpiPath, "manifest.json"));
  const zoteroApp = manifest?.applications?.zotero;
  if (manifest.version !== pkg.version) {
    fail(`manifest version mismatch: ${manifest.version} !== ${pkg.version}`);
  }
  if (zoteroApp?.id !== pkg.config.addonID) {
    fail(`manifest id mismatch: ${zoteroApp?.id} !== ${pkg.config.addonID}`);
  }
  if (zoteroApp?.strict_min_version !== "8.0") {
    fail(
      `manifest strict_min_version mismatch: ${zoteroApp?.strict_min_version}`,
    );
  }
  if (zoteroApp?.strict_max_version !== "11.*") {
    fail(
      `manifest strict_max_version mismatch: ${zoteroApp?.strict_max_version}`,
    );
  }
  const expectedUpdateFile = pkg.version.includes("-")
    ? "update-beta.json"
    : "update.json";
  if (
    typeof zoteroApp?.update_url !== "string" ||
    !zoteroApp.update_url.endsWith(`/${expectedUpdateFile}`)
  ) {
    fail(
      `manifest update_url should end with /${expectedUpdateFile}, got ${zoteroApp?.update_url}`,
    );
  }

  // Verify prefs.js namespace
  const prefsJs = readZipFile(xpiPath, "prefs.js");
  if (!prefsJs.includes(`"${pkg.config.prefsPrefix}.`)) {
    fail(`prefs.js missing prefix ${pkg.config.prefsPrefix}.`);
  }
  if (prefsJs.includes("extensions.zotero.zonezzc.")) {
    fail("prefs.js must not reference legacy extensions.zotero.zonezzc.");
  }

  // Verify bootstrap.js hygiene
  const bootstrapJs = readZipFile(xpiPath, "bootstrap.js");
  if (/\bCu\.unload\b/.test(bootstrapJs)) {
    fail("bootstrap.js must not call removed Cu.unload()");
  }
  if (!/allowUnsafeURL\s*:\s*true/.test(bootstrapJs)) {
    fail(
      "bootstrap.js must pass allowUnsafeURL: true for Gecko 153 jar:file: loading",
    );
  }

  // Verify preferences.xhtml hygiene and XUL control Fluent .label bindings
  const prefsXhtml = readZipFile(xpiPath, "content/preferences.xhtml");
  if (/\bonload\s*=/i.test(prefsXhtml)) {
    fail("preferences.xhtml must not contain inline onload handlers");
  }
  const expectedFtl = `${pkg.config.addonRef}-xmnote.ftl`;
  if (!prefsXhtml.includes(expectedFtl)) {
    fail(`preferences.xhtml does not reference ${expectedFtl}`);
  }

  const zhFtl = readZipFile(xpiPath, `locale/zh-CN/${expectedFtl}`);
  const enFtl = readZipFile(xpiPath, `locale/en-US/${expectedFtl}`);

  const xulControlPattern =
    /<(button|checkbox)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/gi;
  let controlCount = 0;
  let controlMatch;
  while ((controlMatch = xulControlPattern.exec(prefsXhtml)) !== null) {
    controlCount += 1;
    const tag = controlMatch[1].toLowerCase();
    const attrs = controlMatch[2] ?? "";
    const innerText = (controlMatch[4] ?? "").trim();
    const l10nMatch = attrs.match(/data-l10n-id="([^"]+)"/);
    if (!l10nMatch) {
      fail(`preferences.xhtml <${tag}> missing data-l10n-id: ${attrs.trim()}`);
      continue;
    }
    if (tag === "button" && innerText.length > 0) {
      fail(
        `preferences.xhtml <button data-l10n-id="${l10nMatch[1]}"> must not contain inner text`,
      );
    }
    verifyFtlHasLabelAttribute(zhFtl, l10nMatch[1], "zh-CN");
    verifyFtlHasLabelAttribute(enFtl, l10nMatch[1], "en-US");
  }
  if (controlCount === 0) {
    fail("preferences.xhtml contained zero XUL <button>/<checkbox> elements");
  }

  // Verify built JS bundle hygiene
  const bundleEntry = `content/scripts/${pkg.config.addonRef}.js`;
  const bundle = readZipFile(xpiPath, bundleEntry);
  const bannedPatterns = [
    { label: "Zotero.Promise.delay", pattern: /Zotero\.Promise\.delay/ },
    { label: "legacy /send endpoint", pattern: /\/send(?=["'`/\s?#:]|$)/ },
    { label: "getFilePathAsync", pattern: /getFilePathAsync/ },
    { label: "batch-delete", pattern: /batch-delete/i },
    { label: "DELETE /api/v1/", pattern: /DELETE\s+\/api\/v1\//i },
    { label: "HTTP DELETE method literal", pattern: /["']DELETE["']/ },
    { label: "new XMLHttpRequest", pattern: /new\s+XMLHttpRequest\b/ },
    { label: "openPrefsWindow", pattern: /openPrefsWindow/ },
    { label: "ztoolkit", pattern: /ztoolkit/i },
    { label: "Cu.unload", pattern: /\bCu\.unload\b/ },
    { label: "FormData global", pattern: /\bFormData\b/ },
    {
      label: "singular collectionTreeRow",
      pattern: /\bcollectionTreeRow\b(?!s)/,
    },
    { label: "forbidden honorific", pattern: new RegExp(FORBIDDEN_HONORIFIC) },
  ];

  for (const check of bannedPatterns) {
    if (check.pattern.test(bundle)) {
      fail(
        `Built bundle ${bundleEntry} matched banned pattern: ${check.label}`,
      );
    }
  }

  // Verify pure domain layer has zero Zotero/Gecko host global references
  const domainFiles = walkFiles(path.join(ROOT, "src", "domain")).filter((f) =>
    f.endsWith(".ts"),
  );
  const hostGlobalPattern =
    /\b(Zotero|Services|IOUtils|PathUtils|Components|Cc|Ci|Cu)\b/;
  for (const file of domainFiles) {
    const content = fs.readFileSync(file, "utf8");
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
    const match = codeOnly.match(hostGlobalPattern);
    if (match) {
      fail(
        `Domain layer file ${path.relative(ROOT, file)} references host global: ${match[1]}`,
      );
    }
  }

  // Scan repo text files for forbidden honorific
  const scanTargets = [
    ...walkFiles(path.join(ROOT, "src")),
    ...walkFiles(path.join(ROOT, "addon")),
    ...walkFiles(path.join(ROOT, "test")),
    path.join(ROOT, "README.md"),
    path.join(ROOT, "README-en.md"),
    path.join(ROOT, "CLAUDE.md"),
  ];
  for (const file of scanTargets) {
    if (!fs.existsSync(file) || /\.(png|jpg|jpeg|webp|ico)$/i.test(file)) {
      continue;
    }
    const content = fs.readFileSync(file, "utf8");
    if (content.includes(FORBIDDEN_HONORIFIC)) {
      fail(`Forbidden honorific found in ${path.relative(ROOT, file)}`);
    }
  }

  if (process.exitCode && process.exitCode !== 0) {
    process.exit(process.exitCode);
  }

  console.log(
    `[verify-package] OK: ${path.relative(ROOT, xpiPath)} (${stat.size} bytes, ${entries.length} entries, ${controlCount} XUL controls verified, all hygiene checks passed)`,
  );
}

main();
