import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { defaultOptions } from "./args.mjs";
import { createContext } from "./context.mjs";
import { knownLocationsFor } from "./install.mjs";
import { createPlatform } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";
import { detectedList, initialState, menuRows, refreshAvailable } from "./selection.mjs";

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
