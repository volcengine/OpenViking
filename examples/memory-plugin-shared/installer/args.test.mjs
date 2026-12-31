import assert from "node:assert/strict";
import test from "node:test";

import { collectArgv, isServerUrl, parseArgs, usage } from "./args.mjs";
import { UNSET } from "./catalog.mjs";
import { main } from "./install.mjs";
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

test("--with-dependencies and its earlier name --install-node are accepted everywhere; --help lists the new name only", () => {
  for (const platform of [linux(), win()]) {
    for (const name of ["--with-dependencies", "--install-node"]) {
      const { options } = parseArgs(["--yes", name], platform);
      assert.deepEqual([options.yes, options.withDependencies], [true, true], name);
    }
    assert.equal(parseArgs(["--yes"], platform).options.withDependencies, false);
    const text = usage({ isWindows: platform.isWindows });
    assert.match(text, /^ {2}--with-dependencies$/mu);
    assert.match(text, /^ {2}OPENVIKING_WITH_DEPENDENCIES /mu);
    assert.doesNotMatch(text, /install-node|INSTALL_NODE/u);
  }
  for (const name of ["OPENVIKING_WITH_DEPENDENCIES", "OPENVIKING_INSTALL_NODE"]) {
    assert.equal(parseArgs([], win({ [name]: "1" })).options.withDependencies, true, name);
  }
});

test("the launcher's JSON argv keeps empty strings and quotes", () => {
  const argv = collectArgv(["--dist", "tos"], JSON.stringify(["--api-key", "", "--user", "a \"b\""]));
  assert.deepEqual(argv, ["--dist", "tos", "--api-key", "", "--user", "a \"b\""]);
  const { options } = parseArgs(argv, win());
  assert.deepEqual([options.apiKey, options.user], ["", "a \"b\""]);
});

// "not a url" was saved to ovcli.conf and the run went on to "Cannot reach not a url".
test("a server URL new URL() cannot read, or not http(s), is a usage error like an unknown argument", async () => {
  assert.equal(isServerUrl("http://127.0.0.1:1933"), true);
  assert.equal(isServerUrl("https://h.example/a b?q=\"x\""), true);
  for (const bad of ["not a url", "127.0.0.1:1933", "localhost:1933", "ftp://h.example", "http://"]) assert.equal(isServerUrl(bad), false, bad);
  let out = "";
  const io = { stdout: { write: (s) => { out += s; return true; } }, stderr: { write: (s) => { out += s; return true; } }, color: false };
  const status = await main({ argv: ["--yes", "--lang", "en", "--url", "not a url"], platform: linux(), io, engine: { root: "/nowhere", kind: "zip", checkoutDir: null } });
  assert.equal(status, 2, out);
  assert.match(out, /^xx {2}Invalid --url: not a url \(expected an http:\/\/ or https:\/\/ URL, such as http:\/\/127\.0\.0\.1:1933\)\nUsage: install\.sh/u);
});
