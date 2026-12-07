import assert from "node:assert/strict";
import test from "node:test";

import { collectArgv, parseArgs } from "./args.mjs";
import { UNSET } from "./catalog.mjs";
import { createPlatform } from "./platform.mjs";

const linux = (env = {}) => createPlatform({ os: "linux", env: { HOME: "/home/u", ...env } });
const win = (env = {}) => createPlatform({ os: "win32", env: { USERPROFILE: "C:\\Users\\u", ...env } });

test("the launcher's env equivalents are flags on win32 only; a flag or an explicit empty key wins", () => {
  const env = { OPENVIKING_HARNESS: "cursor", OPENVIKING_URL: "http://env", OPENVIKING_API_KEY: "envkey", OPENVIKING_YES: "1" };
  // install.sh reads OPENVIKING_URL/API_KEY as a key the agents use, never as flags.
  const posix = parseArgs([], linux(env)).options;
  assert.deepEqual([posix.harness, posix.url, posix.apiKey, posix.yes], ["", "", UNSET, false]);
  const windows = parseArgs([], win(env)).options;
  assert.deepEqual([windows.harness, windows.url, windows.apiKey, windows.yes], ["cursor", "http://env", "envkey", true]);
  assert.equal(parseArgs([], win({ OPENVIKING_YES: "0" })).options.yes, false);
  assert.equal(parseArgs(["--url", "http://flag"], win(env)).options.url, "http://flag");
  assert.equal(parseArgs(["--api-key", ""], win(env)).options.apiKey, "");
  assert.equal(parseArgs([], win({ openviking_harness: "trae" })).options.harness, "trae", "Windows env names are case-insensitive");
});

test("the launcher's JSON argv keeps empty strings and quotes", () => {
  const argv = collectArgv(["--dist", "tos"], JSON.stringify(["--api-key", "", "--user", "a \"b\""]));
  assert.deepEqual(argv, ["--dist", "tos", "--api-key", "", "--user", "a \"b\""]);
  const { options } = parseArgs(argv, win());
  assert.deepEqual([options.apiKey, options.user], ["", "a \"b\""]);
});
