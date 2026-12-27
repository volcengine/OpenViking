/**
 * Environment pieces that keep a test inside its own temp home on every OS.
 *
 * Node and every host read the home from `USERPROFILE` on Windows and from
 * `HOME` elsewhere (lib/home.mjs), so a test that sets only `HOME` would read
 * and write the Windows runner's real profile. Set both.
 */

/** `HOME` and `USERPROFILE` pointing at one directory. */
export function homeEnv(dir) {
  return { HOME: dir, USERPROFILE: dir };
}

/**
 * `env` with its search path replaced by `value`. Windows spells the key
 * `Path`, and a copy of process.env plus `PATH` would hand the child both,
 * so every spelling is dropped first.
 */
export function withPath(env, value) {
  const rest = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
  return { ...rest, PATH: value };
}
