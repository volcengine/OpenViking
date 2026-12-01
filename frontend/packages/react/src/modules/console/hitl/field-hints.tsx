import { useLocale } from '../../../shared/locale-context.js';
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
  return hitlLabels(useLocale())[code];
}

export function SourceUriHint() {
  return hitlLabels(useLocale()).sourceUriHint;
}

export function TargetPermissionHint() {
  return hitlLabels(useLocale()).targetPermissionHint;
}
