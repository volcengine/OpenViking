import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { defaultOptions } from "./args.mjs";
import { createContext } from "./context.mjs";
import { knownLocationsFor } from "./install.mjs";
import { createPlatform } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";
import { InstallerExit } from "./errors.mjs";
import { detectedList, initialState, menuRows, refreshAvailable, selectHarnesses, validateSelectedHarnesses } from "./selection.mjs";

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

// A Windows install aborted on "No Windows hook form for mcode" whenever ~/.minimax existed.
test("Windows: MiniMax Code is not detected, offered or accepted, even with ~/.minimax present", async () => {
  const home = "C:\\Users\\U";
  const platform = createPlatform({
    os: "win32",
    env: { USERPROFILE: home, LOCALAPPDATA: `${home}\\AppData\\Local`, APPDATA: `${home}\\AppData\\Roaming`, PATH: "C:\\bin" },
    probe: memoryProbe({ files: ["C:\\bin\\mcode.cmd"], dirs: [`${home}\\.minimax`, `${home}\\.cursor`], caseInsensitive: true, pathFlavour: path.win32 }),
  });
  const errors = [];
  const io = { stdout: { write() {} }, stderr: { write: (s) => errors.push(s) }, color: false };
  const ctx = createContext({ platform, io, knownLocations: knownLocationsFor(platform) });
  for (const uninstall of [false, true]) {
    const options = { ...defaultOptions(), yes: true, uninstall };
    const state = initialState(ctx, options);
    refreshAvailable(ctx, state);
    assert.equal(state.have.mcode, false);
    assert.deepEqual(detectedList(state), ["cursor"]);
    assert.equal(menuRows(state).some((row) => row.kind === "mcode"), false);
    await selectHarnesses(ctx, state, options);
    assert.equal(state.selected.includes("mcode"), false);
    state.selected = ["mcode"];
    assert.throws(() => validateSelectedHarnesses(ctx, state, { uninstall }), (error) => error instanceof InstallerExit && error.exitCode === 2);
  }
  assert.match(errors.join(""), /MiniMax Code \(mcode\) is installed by this script on macOS and Linux only/);
});

test("Linux: MiniMax Code is detected from $MINIMAX_DATA_DIR and offered", () => {
  const platform = createPlatform({
    os: "linux",
    env: { HOME: "/home/u", MINIMAX_DATA_DIR: "/data/minimax", PATH: "" },
    probe: memoryProbe({ dirs: ["/data/minimax"] }),
  });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} }, color: false }, knownLocations: knownLocationsFor(platform) });
  const state = initialState(ctx, { ...defaultOptions(), yes: true });
  refreshAvailable(ctx, state);
  assert.deepEqual(detectedList(state), ["mcode"]);
  assert.equal(menuRows(state).some((row) => row.kind === "mcode"), true);
});

// The uninstall picker showed the install title.
test("the --uninstall picker has its own title", async () => {
  const platform = createPlatform({ os: "linux", env: { HOME: "/nonexistent-ov-home", PATH: "" } });
  let shown = null;
  const ui = { interactive: true, raw: true, checklist: async (options) => { shown = options; } };
  const ctx = createContext({ platform, ui, io: { stdout: { write() {} }, stderr: { write() {} }, color: false }, knownLocations: knownLocationsFor(platform) });
  const options = { ...defaultOptions(), uninstall: true };
  const state = initialState(ctx, options);
  await selectHarnesses(ctx, state, options);
  assert.equal(shown.title, "Select the AI tools to uninstall OpenViking from");
});
