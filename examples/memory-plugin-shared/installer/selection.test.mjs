import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { defaultOptions } from "./args.mjs";
import { createContext } from "./context.mjs";
import { knownLocationsFor } from "./install.mjs";
import { createPlatform } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";
import { detectedList, initialState, menuRows, refreshAvailable, selectHarnesses } from "./selection.mjs";

test("Windows: detection through known install locations and PATHEXT; Desktop offered", () => {
  const platform = createPlatform({
    os: "win32",
    env: { USERPROFILE: "C:\\Users\\U", LOCALAPPDATA: "C:\\Users\\U\\AppData\\Local", APPDATA: "C:\\Users\\U\\AppData\\Roaming", PATH: "C:\\bin" },
    probe: memoryProbe({
      files: ["C:\\bin\\opencode.cmd", "C:\\Users\\U\\AppData\\Local\\OpenAI\\Codex\\bin\\1.2.3\\codex.exe", "C:\\bin\\pi.ps1"],
      dirs: ["C:\\Users\\U\\AppData\\Local\\Programs\\cursor", "C:\\Users\\U\\AppData\\Roaming\\Trae"],
      caseInsensitive: true,
      pathFlavour: path.win32,
    }),
  });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} }, color: false }, knownLocations: knownLocationsFor(platform) });
  const state = initialState(ctx, { ...defaultOptions(), yes: true });
  refreshAvailable(ctx, state);
  assert.equal(state.dshDesktopOffered, true);
  assert.deepEqual(detectedList(state), ["codex", "cursor", "trae", "opencode"], "a .ps1 shim alone is not pi");
  assert.equal(menuRows(state).some((row) => row.kind === "dsh-desktop"), true);
});

// The uninstall picker showed the install title and "(installs from npm)".
test("the --uninstall picker says uninstall and marks the hosts it only prints commands for", async () => {
  const platform = createPlatform({ os: "linux", env: { HOME: "/nonexistent-ov-home", PATH: "" } });
  let shown = null;
  const ui = { interactive: true, raw: true, checklist: async (options) => { shown = options; } };
  const ctx = createContext({ platform, ui, io: { stdout: { write() {} }, stderr: { write() {} }, color: false }, knownLocations: knownLocationsFor(platform) });
  const options = { ...defaultOptions(), uninstall: true };
  const state = initialState(ctx, options);
  await selectHarnesses(ctx, state, options);
  assert.equal(shown.title, "Select the AI tools to uninstall OpenViking from");
  const rows = shown.rows();
  const note = (label) => rows.find((row) => row.label === label)?.note;
  assert.equal(note("CLI (ov)"), "(prints its uninstall command)");
  assert.equal(note("Claude Code"), "(prints its uninstall command)");
  assert.equal(note("Cursor"), "(not installed)");
  assert.ok(!rows.some((row) => /installs from npm/u.test(row.note || "")));
});

// A TraeCode CLI 2.0 row is a Codex-format row, but --uninstall does remove its legacy hooks (codex module).
test("the --uninstall picker says a TraeCode CLI row loses its old hooks and gets the plugin's uninstall command", async () => {
  const platform = createPlatform({ os: "linux", env: { HOME: "/nonexistent-ov-home", PATH: "" } });
  let shown = null;
  const ui = { interactive: true, raw: true, checklist: async (options) => { shown = options; } };
  const ctx = createContext({ platform, ui, io: { stdout: { write() {} }, stderr: { write() {} }, color: false }, knownLocations: knownLocationsFor(platform) });
  const options = { ...defaultOptions(), uninstall: true };
  const state = initialState(ctx, options);
  state.menuCodexBins.push("traex");
  await selectHarnesses(ctx, state, options);
  const note = (label) => shown.rows().find((row) => row.label === label)?.note;
  assert.equal(note("TraeCode CLI 2.0"), "(removes the old hooks; prints the plugin's uninstall command)");
  assert.equal(note("Codex"), "(prints its uninstall command)");
});
