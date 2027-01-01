import type { Connection } from '#/features/admin/vikingbot/api'
import { AllowedSendersSettings } from '#/features/admin/vikingbot/providers/dingtalk/allowed-senders'
import { DingTalkSetup } from '#/features/admin/vikingbot/providers/dingtalk/dingtalk-setup'
import { FeishuConnect } from '#/features/admin/vikingbot/providers/feishu/connect'
import { ConnectionCredentials } from '#/features/admin/vikingbot/providers/feishu/connection-credentials'
import { ReplySettings } from '#/features/admin/vikingbot/providers/feishu/reply-settings'

// Each supported platform owns its setup and credential UI.
export const providers = {
  feishu: {
    label: 'feishu' as const,
    addLabel: 'addFeishu' as const,
    Setup: FeishuConnect,
    Credentials: ConnectionCredentials,
    Settings: ReplySettings,
    summary: (connection: Connection) =>
      connection.settings?.thread_require_mention === false
        ? ('withoutMention' as const)
        : ('onlyMention' as const),
  },
  dingtalk: {
    label: 'dingtalk' as const,
    addLabel: 'addDingtalk' as const,
    Setup: DingTalkSetup,
    Credentials: ConnectionCredentials,
    Settings: AllowedSendersSettings,
    summary: () => 'onlyMention' as const,
  },
}
export const upcomingProviders = ['Slack', 'Discord', 'Telegram']
export function getProvider(type?: string) {
  const key = type ?? 'feishu'
  return Object.hasOwn(providers, key)
    ? providers[key as keyof typeof providers]
    : undefined
}
