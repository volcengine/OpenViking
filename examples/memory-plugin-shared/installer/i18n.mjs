// Every message is an inline `t(en, zh)` pair; this module only decides which side wins.

export function langFromLocale(locale) {
  const text = String(locale || "");
  return /^zh|zh_CN|zh_TW|zh_HK/u.test(text) ? "zh" : "en";
}

/**
 * OPENVIKING_LANG, then LC_ALL, then LANG, then the macOS user defaults.
 * Windows: the launcher already spoke in the display language and passes it as OPENVIKING_LANG_DETECTED,
 * which wins over LC_ALL and LANG so one run keeps one language; unlike OPENVIKING_LANG it does not skip
 * the language question. Intl, the fallback, reports the regional-format locale, not the display language.
 */
export function detectLangDefault(platform, {
  appleLocale = () => readAppleLocale(platform),
  intlLocale = () => Intl.DateTimeFormat().resolvedOptions().locale,
} = {}) {
  const nonEmpty = (name) => {
    const value = platform.getEnv(name);
    return value === undefined || value === "" ? "" : value;
  };
  let locale = nonEmpty("OPENVIKING_LANG");
  if (locale === "" && platform.isWindows) {
    const hinted = nonEmpty("OPENVIKING_LANG_DETECTED");
    if (hinted === "en" || hinted === "zh") return hinted;
  }
  locale = locale || nonEmpty("LC_ALL") || nonEmpty("LANG");
  if (locale === "" || locale === "C" || locale.startsWith("C.") || locale === "POSIX") {
    if (platform.os === "darwin") locale = safe(appleLocale);
    else if (platform.isWindows) locale = safe(intlLocale).replace(/-/gu, "_");
  }
  return langFromLocale(locale);
}

function safe(read) {
  try { return String(read() || ""); } catch { return ""; }
}

function readAppleLocale(platform) {
  const result = platform.spawnSync?.("defaults", ["read", "-g", "AppleLocale"], { encoding: "utf8" });
  return result && result.status === 0 ? String(result.stdout || "").trim() : "";
}
