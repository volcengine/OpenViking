import { useI18nRevision } from '../../../shared/locale-context.js';
import { hitlLabels } from './locales.js';

export function FieldError({
  code,
}: {
  code:
    | 'required'
    | 'uriInvalid'
    | 'nameInvalid'
    | 'targetNotDirectory'
    | 'targetReadOnly'
    | 'targetCheckFailed'
    | 'targetOverlap'
    | 'targetNamespaceRoot'
    | 'targetSkillNamespace';
}) {
  useI18nRevision();
  return hitlLabels()[code];
}

export function SourceUriHint() {
  useI18nRevision();
  return hitlLabels().sourceUriHint;
}

export function TargetPermissionHint() {
  useI18nRevision();
  return hitlLabels().targetPermissionHint;
}
