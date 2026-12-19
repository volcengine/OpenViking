// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking Skills as the model sees them: candidates by name, description
// and SKILL.md location in one bounded `<openviking_skills>` block. Three
// places render it, so one rule in agent/openviking.md covers all of them:
// - the block an `openviking_find` attaches for whoever does the work
//   (actions/service.mjs), from the instance's private Skills only;
// - an explicit Skill search, `context_type: "skill"` (ov-tools.mjs);
// - the opt-in push after a line or a worker brief (agents[].ovSkillRecall,
//   ov-recall.mjs).
// OpenViking's /api/v1/skills/find answers by package (one hit per Skill),
// unlike the general find, which ranks the files inside a package.

export const SKILLS_ROOT = 'viking://~/skills';
export const SKILL_SCORE_THRESHOLD = 0.35;
export const SKILL_QUERY_MAX_CHARS = 2_000;
const SKILL_LIMIT = 8;
const SKILL_DESCRIPTION_CHARS = 200;
const SKILL_BLOCK_BYTES = 3_200;

const escapeAttribute = (value) => String(value).replace(/[&"<>]/g, (char) => (
  { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[char]));

const skillRoot = (skill) => String(skill.root_uri || skill.uri).replace(/\/SKILL\.md$/, '').replace(/\/+$/, '');

// The SKILL.md a candidate is read from.
export const skillDefinitionUri = (skill) => `${skillRoot(skill)}/SKILL.md`;

// Hits that name one Skill package: a name and a root below a skills
// directory, not the directory itself.
export function validSkills(skills, { limit = null } = {}) {
  const filtered = (Array.isArray(skills) ? skills : [])
    .filter((skill) => skill?.name && (skill.root_uri || skill.uri) && !/\/skills$/.test(skillRoot(skill)));
  return limit ? filtered.slice(0, limit) : filtered;
}

// The block for up to `limit` candidates in the order given (the server's
// relevance order), or null for none. Descriptions are cut to 200 characters;
// past the byte budget the last candidates go, named as a count.
export function skillSummary(skills, { limit = SKILL_LIMIT } = {}) {
  const candidates = validSkills(skills, { limit });
  if (!candidates.length) return null;
  const open = '<openviking_skills>';
  const close = '</openviking_skills>';
  const lines = [];
  const bytes = (value) => Buffer.byteLength(value, 'utf8');
  const render = (items, note = null) => `${open}\n${[...items, ...(note ? [note] : [])].join('\n')}\n${close}`;
  const formatFull = (skill) => {
    const description = [...String(skill.description ?? '').replace(/\s+/g, ' ').trim()];
    const short = description.length > SKILL_DESCRIPTION_CHARS
      ? `${description.slice(0, SKILL_DESCRIPTION_CHARS - 1).join('')}…` : description.join('');
    return `- ${escapeAttribute(skill.name)}: ${escapeAttribute(short)} ${escapeAttribute(skillDefinitionUri(skill))}`;
  };
  const formatCompact = (skill) => `- ${escapeAttribute(skill.name)} ${escapeAttribute(skillDefinitionUri(skill))}`;
  for (let index = 0; index < candidates.length; index += 1) {
    const line = formatFull(candidates[index]);
    const remaining = candidates.length - index - 1;
    const note = remaining > 0 ? `- ${remaining} more Skill(s) not shown` : null;
    if (bytes(render([...lines, line], note)) <= SKILL_BLOCK_BYTES) {
      lines.push(line);
      continue;
    }
    if (!lines.length) {
      const compact = formatCompact(candidates[index]);
      if (bytes(render([compact], note)) <= SKILL_BLOCK_BYTES) lines.push(compact);
    }
    break;
  }
  const omitted = candidates.length - lines.length;
  if (omitted) {
    let count = omitted;
    let note = `- ${count} more Skill(s) not shown`;
    while (lines.length && bytes(render(lines, note)) > SKILL_BLOCK_BYTES) {
      lines.pop();
      count += 1;
      note = `- ${count} more Skill(s) not shown`;
    }
    return render(lines, note);
  }
  return render(lines);
}
