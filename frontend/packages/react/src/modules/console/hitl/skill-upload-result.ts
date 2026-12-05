import { parseCompileUri } from './uris.js';

export interface SkillResult {
  root_uri?: string;
  uri?: string;
}

export function uploadedSkillEntry(result: SkillResult) {
  const uri = result?.root_uri ?? result?.uri;
  const root = typeof uri === 'string' ? parseCompileUri(uri) : undefined;
  if (root) {
    return {
      uri: root.endsWith('/SKILL.md') ? root : `${root}/SKILL.md`,
      name: 'SKILL.md',
      type: 'file' as const,
    };
  }
}
