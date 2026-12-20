// Kilo discovers one JavaScript module under its global plugin/ directory.
// Keep the implementation and proxy beside the shared flow. Kilo also loads
// skills from its own skills/ directory, without editing kilo.json[c].
import { pathToFileURL } from "node:url";

import { HOST_SKILLS } from "../catalog.mjs";
import { InstallerExit } from "../errors.mjs";
import { nodeCommand, uninstallCommand } from "../self-copy.mjs";
import { assembleAgentIntegration, installHostSkills, uninstallHostSkills } from "../steps/agent-integration.mjs";
import { importCheck, rerunText, validationResult } from "./opencode.mjs";

const entry = (ctx) => ctx.platform.path.join(ctx.paths.integration("kilo"), "hosts", "kilo", "plugin.mjs");
const loader = (ctx) => `export { default } from ${JSON.stringify(pathToFileURL(entry(ctx)).href)};\n`;

function checkLoader(ctx, file) {
  const current = ctx.readText(file);
  if (current !== null && current !== loader(ctx)) {
    throw new InstallerExit(1, ctx.t(`Kilo plugin already exists or was edited. Keeping ${file}`, `Kilo 插件已存在或已编辑，已保留 ${file}`));
  }
}

export default {
  ids: ["kilo"],

  plan(ctx, sel) {
    checkLoader(ctx, sel.paths.loader);
    ctx.plan({
      harness: sel.id,
      label: sel.label,
      paths: [sel.paths.loader, ctx.paths.integration(sel.id),
        ...HOST_SKILLS.map((skill) => ctx.platform.path.join(sel.paths.skills, skill))],
    });
  },

  async install(ctx, sel) {
    checkLoader(ctx, sel.paths.loader);
    await ctx.bundle.ensure();
    const root = assembleAgentIntegration(ctx, { host: sel.id });
    installHostSkills(ctx, sel.id, ctx.platform.path.join(root, "skills"), sel.paths.skills);
    ctx.writeText(sel.paths.loader, loader(ctx), { mode: 0o600 });
    return { status: "done" };
  },

  async uninstall(ctx, sel) {
    if (ctx.readText(sel.paths.loader) === loader(ctx)) ctx.remove(sel.paths.loader);
    uninstallHostSkills(ctx, sel.id, sel.paths.skills);
    ctx.remove(ctx.paths.integration(sel.id));
    return { status: "done" };
  },

  async validate(ctx, sel) {
    const problems = [];
    if (ctx.readText(sel.paths.loader) !== loader(ctx) || !await importCheck(ctx, entry(ctx))) {
      problems.push(ctx.t("Kilo Code plugin failed to load", "Kilo Code 插件加载失败"));
    }
    for (const problem of problems) ctx.error(problem);
    return validationResult(problems, problems.length > 0);
  },

  nextSteps(ctx, sel) {
    return {
      harness: sel.id,
      title: "Kilo Code",
      next: ctx.t("restart Kilo Code", "重启 Kilo Code"),
      updates: rerunText(ctx),
      verify: nodeCommand(ctx.platform, ctx.platform.path.join(ctx.paths.integration(sel.id), "scripts", "ov-memory-doctor.mjs")),
      uninstall: uninstallCommand(ctx, sel.id),
    };
  },
};
