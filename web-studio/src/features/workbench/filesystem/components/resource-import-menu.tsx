import {
  CalendarClockIcon,
  LinkIcon,
  ListChecksIcon,
  PuzzleIcon,
  RefreshCwIcon,
  UploadIcon,
} from 'lucide-react'
import { cloneElement } from 'react'
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'

import { VISIBLE_REMOTE_RESOURCE_DESCRIPTORS } from '#/features/workbench/resources/components/remote-resource-descriptors'
import type { RemoteResourceTypeSelection } from '#/features/workbench/resources/lib/resource-source'
import { getRemoteResourceCapabilities } from '#/features/workbench/resources/lib/resource-source-strategy'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '#/shared/ui/dropdown-menu'

export type ResourceImportEntry =
  | { mode: 'upload' }
  | { mode: 'remote'; source: RemoteResourceTypeSelection; sync?: boolean }

export function ResourceImportMenu({
  trigger,
  onImport,
  onImportSkill,
  onManageSync,
  onManageCompileSchedules,
}: {
  trigger: ReactElement<{ disabled?: boolean }>
  onImport: (entry: ResourceImportEntry) => void
  onImportSkill: () => void
  onManageSync: () => void
  onManageCompileSchedules: () => void
}) {
  const { t } = useTranslation(['filesystem', 'addResource'])

  return (
    <DropdownMenu modal={false}>
      {/* Global import chooses its own target. Only the separate folder action
          depends on the current directory; sync and schedules stay available. */}
      <DropdownMenuTrigger
        render={cloneElement(trigger, { disabled: false })}
      />
      <DropdownMenuContent
        align="end"
        className="w-44 rounded-lg p-1.5 [&_[role=menuitem]]:min-h-9"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('importMenu.resources')}</DropdownMenuLabel>
          <DropdownMenuItem onClick={() => onImport({ mode: 'upload' })}>
            <UploadIcon />
            {t('importMenu.localUpload')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => onImport({ mode: 'remote', source: 'webPage' })}
          >
            <LinkIcon />
            {t('importMenu.webLink')}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <RefreshCwIcon />
              {t('importMenu.sync')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-36 rounded-lg p-1.5">
              {VISIBLE_REMOTE_RESOURCE_DESCRIPTORS.filter(
                ({ type }) => getRemoteResourceCapabilities(type).watch,
              ).map(({ type, icon: Icon }) => (
                <DropdownMenuItem
                  key={type}
                  onClick={() =>
                    onImport({ mode: 'remote', source: type, sync: true })
                  }
                >
                  <Icon />
                  {t(`addResource:sourcePicker.${type}`)}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onManageSync}>
                <ListChecksIcon />
                {t('importMenu.manageSync')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onClick={onManageCompileSchedules}>
            <CalendarClockIcon />
            {t('importMenu.manageCompileSchedules')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onImportSkill}>
          <PuzzleIcon />
          {t('importMenu.skill')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
