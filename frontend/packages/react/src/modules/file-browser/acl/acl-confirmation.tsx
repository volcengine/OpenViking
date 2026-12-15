import { Button } from '@arco-design/web-react';

import { useEffect, useId, useRef } from 'react';

import { AclEntry } from './acl-entry.js';
import type { AclText } from './acl-labels.js';
import { restoreDiff } from './acl-model.js';
import type { AclModel } from './use-acl-report.js';

export function AclConfirmation({
  model,
  text,
  title,
}: {
  model: AclModel;
  text: AclText;
  title: string;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const restore = model.confirmation?.kind === 'restore';
  const removed = restore && model.report ? restoreDiff(model.report) : [];
  // Focus the safe action in the committed confirmation DOM; the click that
  // requests it runs before the Cancel button exists. No listener needs cleanup;
  // AclModal restores focus to its heading after confirmation removal.
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <section
      className={
        restore
          ? 'ov-file-browser-acl__confirmation ov-file-browser-acl__confirmation--restore'
          : 'ov-file-browser-acl__confirmation'
      }
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <h2 id={titleId}>{title}</h2>
      <p id={descriptionId}>
        {restore ? text.restoreDescription : text.stopDescription}
      </p>
      {removed.length ? (
        <ul className="ov-file-browser-acl__removed-grants">
          {removed.map((entry) => (
            <AclEntry
              key={entry.principal}
              entry={entry}
              source={text.direct}
              text={text}
              disabled
              removing
            />
          ))}
        </ul>
      ) : null}
      <div className="ov-file-browser-acl__buttons">
        <Button
          size="small"
          type="default"
          ref={cancel}
          htmlType="button"
          disabled={model.phase === 'saving'}
          onClick={model.cancel}
        >
          {text.cancel}
        </Button>
        <Button
          size="small"
          type="primary"
          htmlType="button"
          className="ov-file-browser-acl__primary"
          disabled={model.phase === 'saving'}
          onClick={model.confirm}
        >
          {model.phase === 'saving'
            ? text.saving
            : restore
              ? text.restore
              : text.confirm}
        </Button>
      </div>
    </section>
  );
}
