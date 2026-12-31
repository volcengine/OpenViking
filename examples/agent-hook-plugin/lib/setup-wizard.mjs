/**
 * Interactive ovcli.conf setup wizard shared by the OpenViking memory plugins.
 *
 * Lets a pure-marketplace install (no installer script) configure the server
 * URL and API key that both the lifecycle hooks and the stdio MCP proxy read:
 *
 *   node <plugin>/scripts/setup.mjs
 *
 * Conventions: show current values, keep existing secrets on empty input,
 * merge-write (never drop unknown fields), back up the previous file, 0600.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadCredentialFiles } from "./credentials.mjs";
import { MANAGED_SERVICES } from "./managed-services.mjs";

const LOCAL_URL = "http://127.0.0.1:1933";

function maskSecret(value) {
  const s = String(value || "");
  if (!s) return "(not set)";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}…${s.slice(-4)} (${s.length} chars)`;
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return {};
  }
}

export async function runSetupWizard({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  // cliPath is empty until the file exists; first-run writes go to the candidate
  // path (OPENVIKING_CLI_CONFIG_FILE, else ~/.openviking/ovcli.conf).
  const { cliPath, cliPathCandidate } = loadCredentialFiles(env);
  const targetPath = cliPath || cliPathCandidate;
  const current = readJsonSafe(targetPath);
  const rl = createInterface({ input, output });
  const say = (line = "") => output.write(`${line}\n`);

  try {
    say("OpenViking context plugin setup");
    say(`Config file: ${targetPath}`);
    say("");
    say("Current values:");
    say(`  url:     ${current.url || "(not set)"}`);
    say(`  api_key: ${maskSecret(current.api_key)}`);
    if (current.account) say(`  account: ${current.account}`);
    if (current.user) say(`  user:    ${current.user}`);
    say("");

    const defaultUrl = current.url || LOCAL_URL;
    say("Where do you connect to OpenViking?");
    const { volcengine, byteplus } = MANAGED_SERVICES;
    say(`  1) Self-hosted / local                     [${LOCAL_URL}]`);
    say(`  2) OpenViking Managed Service (${volcengine.label}) [${volcengine.url}]`);
    say(`  3) OpenViking Managed Service (${byteplus.label})   [${byteplus.url}]`);
    say(`  4) Custom URL / keep current               [${defaultUrl}]`);
    const mode = (await rl.question("Choice [1/2/3/4, default 4]: ")).trim();
    const service = { 2: volcengine, 3: byteplus }[mode];
    let url = defaultUrl;
    if (mode === "1") {
      url = LOCAL_URL;
    } else if (service) {
      url = service.url;
    } else {
      const answer = (await rl.question(`Server URL [${defaultUrl}]: `)).trim();
      if (answer) url = answer;
    }

    let apiKey = current.api_key || "";
    if (service) {
      // A key issued by another server is not valid here.
      const savedKey = String(current.url || "").replace(/\/+$/, "") === url ? apiKey : "";
      say("Get an API key in the OpenViking console, under User Management → API Key:");
      say(`  ${service.consoleUrl}`);
      const keyPrompt = savedKey ? `API key [enter = keep ${maskSecret(savedKey)}]: ` : "API key: ";
      for (;;) {
        const keyAnswer = (await rl.question(keyPrompt)).trim();
        apiKey = keyAnswer === "-" ? "" : keyAnswer || savedKey;
        if (apiKey) break;
        say("An API key is required for the OpenViking Managed Service.");
      }
    } else {
      const keyPrompt = apiKey
        ? `API key [enter = keep ${maskSecret(apiKey)}, '-' = clear]: `
        : "API key (leave empty for unauthenticated local mode): ";
      const keyAnswer = (await rl.question(keyPrompt)).trim();
      if (keyAnswer === "-") apiKey = "";
      else if (keyAnswer) apiKey = keyAnswer;
    }

    const next = { ...current, url, api_key: apiKey };

    say("");
    say("Changes:");
    say(`  url:     ${current.url || "(not set)"} -> ${next.url}`);
    say(`  api_key: ${maskSecret(current.api_key)} -> ${maskSecret(next.api_key)}`);
    const confirm = (await rl.question("Write config? [Y/n] ")).trim().toLowerCase();
    if (confirm === "n" || confirm === "no") {
      say("Aborted; nothing written.");
      return { written: false, path: targetPath };
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    if (existsSync(targetPath)) {
      copyFileSync(targetPath, `${targetPath}.bak.${Date.now()}`);
    }
    writeFileSync(targetPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      /* best effort on platforms without chmod semantics */
    }
    say(`Written: ${targetPath}`);
    say("The stdio MCP proxy and hooks pick this up on the next harness start.");
    return { written: true, path: targetPath };
  } finally {
    rl.close();
  }
}
