import assert from "node:assert/strict";
import test from "node:test";

import { collectArgv, isSendableApiKey, isServerUrl, parseArgs } from "./args.mjs";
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
  const run = async (argv, platform) => {
    let out = "";
    const io = { stdout: { write: (s) => { out += s; return true; } }, stderr: { write: (s) => { out += s; return true; } }, color: false };
    return { status: await main({ argv, platform, io, engine: { root: "/nowhere", kind: "zip", checkoutDir: null } }), out };
  };
  const flag = await run(["--yes", "--lang", "en", "--url", "not a url"], linux());
  assert.equal(flag.status, 2, flag.out);
  assert.match(flag.out, /^xx {2}Invalid --url: not a url \(expected an http:\/\/ or https:\/\/ URL, such as http:\/\/127\.0\.0\.1:1933\)\nUsage: install\.sh/u);
  const zh = await run(["--yes", "--lang", "zh", "--url", "localhost:1933"], linux());
  assert.match(zh.out, /--url 无效：localhost:1933/u);
  const env = await run(["--yes", "--lang", "en"], win({ OPENVIKING_URL: "not a url" }));
  assert.equal(env.status, 2, env.out);
  assert.match(env.out, /Invalid OPENVIKING_URL: not a url/u);
});

// fetch refused to build the header and the run reported "Cannot reach <url>" for a server that was fine.
test("an API key with characters outside printable ASCII is a usage error; empty still means no key", async () => {
  assert.equal(isSendableApiKey(""), true);
  assert.equal(isSendableApiKey("key with spaces-_.~!"), true);
  for (const bad of ["ｓｋ－ｆｕｌｌｗｉｄｔｈ", "sk-密钥", "sk-é", "sk\tx", "sk\r"]) assert.equal(isSendableApiKey(bad), false, JSON.stringify(bad));
  const run = async (argv, platform) => {
    let out = "";
    const io = { stdout: { write: (s) => { out += s; return true; } }, stderr: { write: (s) => { out += s; return true; } }, color: false };
    return { status: await main({ argv, platform, io, engine: { root: "/nowhere", kind: "zip", checkoutDir: null } }), out };
  };
  const flag = await run(["--yes", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", "sk-密钥"], linux());
  assert.equal(flag.status, 2, flag.out);
  assert.match(flag.out, /^xx {2}Invalid --api-key: the API key contains characters other than printable ASCII \(such as full-width or CJK characters\), which cannot be sent in a request header\. Copy the key again\.\nUsage: install\.sh/u);
  assert.doesNotMatch(flag.out, /密钥/u, "the key itself is not printed");
  const env = await run(["--yes", "--lang", "zh"], win({ OPENVIKING_API_KEY: "ｓｋ" }));
  assert.equal(env.status, 2, env.out);
  assert.match(env.out, /OPENVIKING_API_KEY 无效：API key 含有可打印 ASCII 以外的字符/u);
});
