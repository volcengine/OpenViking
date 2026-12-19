import {
  agentConnectAssetsUrl,
  type AgentConnectIconAsset,
} from './catalog.js';
import type { CSSProperties } from 'react';
import McpIcon from '../../../../icons/svg/agent-connect/mcp.svg?react';
import CliIcon from '../../../../icons/svg/agent-connect/cli.svg?react';
import ApiIcon from '../../../../icons/svg/agent-connect/api.svg?react';
import SdkIcon from '../../../../icons/svg/agent-connect/sdk.svg?react';

const bundledIcons = {
  'mcp.svg': McpIcon,
  'cli.svg': CliIcon,
  'api.svg': ApiIcon,
  'sdk.svg': SdkIcon,
};

export function AgentConnectIcon({
  asset,
  className,
}: {
  asset: AgentConnectIconAsset;
  className: string;
}) {
  const Icon =
    asset.monochrome && Object.hasOwn(bundledIcons, asset.file)
      ? bundledIcons[asset.file as keyof typeof bundledIcons]
      : undefined;
  if (Icon) {
    return <Icon className={className} aria-hidden="true" focusable="false" />;
  }
  const url = `${agentConnectAssetsUrl}image/agent-connect/${asset.file}`;
  if (asset.monochrome) {
    return (
      <span
        aria-hidden="true"
        className={`${className} ov-agent-connect__icon-mask`}
        data-icon-file={asset.file}
        style={
          {
            '--ov-ui-agent-connect-remote-mask': `url("${url}")`,
          } as CSSProperties
        }
      />
    );
  }
  return (
    <img
      src={url}
      className={className}
      alt=""
      decoding="async"
      referrerPolicy="no-referrer"
    />
  );
}
