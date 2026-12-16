import { useCallback } from 'react';
import type { RefObject } from 'react';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { ExperienceTrajectoryDetail } from './experience-trajectory-detail.js';
import type { ExperienceTrajectory } from './types.js';
import type { ExperienceDataSource } from './experience-data-source.js';
import { readFileContent } from '../file-browser/fs-read-content.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';

type LoadMessages = NonNullable<ExperienceDataSource['trajectoryMessages']>;
type LoadOptions = OvRequestOptions & { signal: AbortSignal };

export function ExperienceTrajectoryDetailPane({
  trajectory,
  triggerRef,
  requestOptions,
  loadMessages,
  onClose,
  onOpenUri,
}: {
  trajectory: ExperienceTrajectory;
  triggerRef: RefObject<HTMLButtonElement | null>;
  requestOptions?: OvRequestOptions;
  loadMessages: LoadMessages;
  onClose: () => void;
  onOpenUri?: (uri: string) => void;
}) {
  const { uri } = trajectory;
  const readDocument = useCallback(
    async (client: OvClient, options: LoadOptions) =>
      (await readFileContent(client, uri, options)).content,
    [uri],
  );
  const readMessages = useCallback(
    async (_client: OvClient, { signal }: LoadOptions) =>
      loadMessages({ uri, signal }),
    [uri, loadMessages],
  );
  const content = useDashboardQuery(readDocument, requestOptions);
  const messages = useDashboardQuery(readMessages, requestOptions);
  return (
    <ExperienceTrajectoryDetail
      trajectory={trajectory}
      triggerRef={triggerRef}
      content={content.data}
      messages={messages.data}
      contentState={{ ...content, onRetry: content.retry }}
      messagesState={{ ...messages, onRetry: messages.retry }}
      onClose={onClose}
      onOpenUri={onOpenUri}
    />
  );
}
