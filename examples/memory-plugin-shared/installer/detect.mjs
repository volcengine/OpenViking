export function detectHarness(platform, spec, { bins } = {}) {
  const os = platform.os;
  const detect = spec.detect || {};
  const excluded = (file) => (detect.excludeSuffixes?.[os] || []).some((suffix) => {
    const real = platform.probe.realpath(file);
    return platform.isWindows ? real.toLowerCase().endsWith(suffix.toLowerCase()) : real.endsWith(suffix);
  });

  const commands = spec.perBin ? bins || detect.commands || [] : detect.commands || [];
  for (const command of commands) {
    const hit = platform.whichAll(command).find((file) => !excluded(file));
    if (hit) return { detected: true, via: hit };
  }

  const envCli = spec.cli?.env ? platform.getEnv(spec.cli.env) : "";
  if (envCli && platform.probe.isFile(envCli)) return { detected: true, via: envCli };
  for (const file of platform.expandLocations(spec.cli?.known || {})) {
    if (platform.probe.isFile(file)) return { detected: true, via: file };
  }

  const dirs = detect.dirs ? detect.dirs[os] ?? detect.dirs.all ?? [] : [];
  for (const dirSpec of dirs) {
    const dir = platform.resolvePath(dirSpec);
    if (dir && platform.probe.isDirectory(dir)) return { detected: true, via: dir };
  }
  return { detected: false, via: null };
}

/** Every catalog path of a harness resolved for this platform (null where the OS has none). */
export function resolveHarnessPaths(platform, spec) {
  const out = {};
  for (const [name, value] of Object.entries(spec.paths || {})) {
    const perCli = value && typeof value === "object" && !Array.isArray(value)
      && !["win32", "darwin", "linux", "all"].some((key) => key in value);
    out[name] = perCli
      ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, platform.resolvePath(inner)]))
      : platform.resolvePath(value);
  }
  return out;
}
