import { i18next } from '../../i18n/instance.js';
import type { WikiManualConflictErrorCode } from './wiki-manual-conflict-save.js';

export function getWikiManualConflictError(code: WikiManualConflictErrorCode) {
  switch (code) {
    case 'metadata-invalid':
      return i18next.t(
        'file_browser_wiki_manual_conflict_metadata_invalid',
        '原冲突记录缺失或格式无效，请重新读取后再试。',
      );
    case 'record-mismatch':
      return i18next.t(
        'file_browser_wiki_manual_conflict_record_mismatch',
        '所选冲突记录已变化，请重新打开对应冲突后再试。',
      );
    case 'body-unchanged':
      return i18next.t(
        'file_browser_wiki_manual_conflict_body_unchanged',
        '尚未修改 Wiki 正文，不能将所选冲突标记为已修复。',
      );
    case 'time-invalid':
      return i18next.t(
        'file_browser_wiki_manual_conflict_time_invalid',
        '修复时间不能早于冲突发现时间。',
      );
  }
}
