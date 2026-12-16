import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import { renderFileTypeIcon } from '../../shared/file-type-icon.js';
import { MiddleEllipsisPath } from '../middle-ellipsis-path/index.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { BotPopover } from './bot-popover.js';
import type {
  VikingBotReference,
  VikingBotReferences,
} from './capabilities.js';
import type { VikingBotLabels } from './model.js';

const VISIBLE_LIMIT = 5;

function ReferenceTag({
  item,
  labels,
  disabled,
  onRemove,
  onOpenUri,
}: {
  item: VikingBotReference;
  labels: Required<VikingBotLabels>;
  disabled?: boolean;
  onRemove: () => void;
  onOpenUri?: (_uri: string) => void;
}) {
  const path = (
    <MiddleEllipsisPath
      value={item.uri}
      className="ov-viking-bot__reference-path"
    />
  );
  return (
    <span className="ov-viking-bot__reference-tag">
      {item.type === 'directory' ? (
        <VikingBotIcon name="contextFolder" width={14} height={14} />
      ) : (
        renderFileTypeIcon(item.name, { size: 14 })
      )}
      {onOpenUri ? (
        <ResourceLink
          className="ov-viking-bot__reference-open"
          aria-label={labels.openReference.replace('{uri}', item.uri)}
          uri={item.uri}
          onOpenUri={onOpenUri}
        >
          {path}
        </ResourceLink>
      ) : (
        path
      )}
      <button
        type="button"
        className="ov-viking-bot__reference-remove"
        disabled={disabled}
        aria-label={`${labels.removeReference}: ${item.uri}`}
        onClick={onRemove}
      >
        <VikingBotIcon name="contextClose" width={14} height={14} />
      </button>
    </span>
  );
}

export function ReferenceTags({
  config,
  labels,
  disabled,
  onOpenUri,
}: {
  config?: VikingBotReferences;
  labels: Required<VikingBotLabels>;
  disabled?: boolean;
  onOpenUri?: (_uri: string) => void;
}) {
  if (!config?.selected.length) {
    return null;
  }
  const items = config.selected;
  const remaining = items.slice(VISIBLE_LIMIT);
  const renderTag = (item: VikingBotReference, index: number) => (
    <ReferenceTag
      key={`${item.uri}:${index}`}
      item={item}
      labels={labels}
      disabled={disabled}
      onOpenUri={onOpenUri}
      onRemove={() =>
        config.onChange(items.filter((_, position) => position !== index))
      }
    />
  );
  return (
    <div className="ov-viking-bot__reference-tags">
      {items.slice(0, VISIBLE_LIMIT).map((item, index) => (
        <div
          className="ov-viking-bot__reference-row"
          key={`${item.uri}:${index}`}
          data-reference-row
        >
          {renderTag(item, index)}
          {index === VISIBLE_LIMIT - 1 && remaining.length > 0 ? (
            <BotPopover
              label={labels.reference}
              placement="top"
              hover
              trigger={(props) => (
                <button
                  {...props}
                  type="button"
                  className="ov-viking-bot__reference-more"
                >
                  +{remaining.length}
                </button>
              )}
            >
              {() => (
                <div className="ov-viking-bot__reference-overflow">
                  {remaining.map((entry, position) =>
                    renderTag(entry, position + VISIBLE_LIMIT),
                  )}
                </div>
              )}
            </BotPopover>
          ) : null}
        </div>
      ))}
    </div>
  );
}
