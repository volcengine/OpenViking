import {
  BoxesIcon,
  CornerDownRightIcon,
  GlobeIcon,
  KeyRoundIcon,
  RouteIcon,
} from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

import { PLAIN_INPUT_PROPS } from '#legacy/shared/lib/form-input'
import { Button } from '#legacy/shared/ui/button'
import { Checkbox } from '#legacy/shared/ui/checkbox'
import { Input } from '#legacy/shared/ui/input'
import { RadioGroup, RadioGroupItem } from '#legacy/shared/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '#legacy/shared/ui/select'

import { ExternalTextLink } from '#legacy/features/admin/gateway/components/docs-link'
import { KeyValueEditor } from '#legacy/features/admin/gateway/components/key-value-editor'
import { Notice } from '#legacy/features/admin/gateway/components/notice'
import { NumberInput } from '#legacy/features/admin/gateway/components/number-input'
import { PriceEditor } from '#legacy/features/admin/gateway/components/price-editor'
import {
  CUSTOM_PROVIDER,
  ProviderPicker,
} from '#legacy/features/admin/gateway/components/provider-picker'
import { useReadOnly } from '#legacy/features/admin/gateway/components/read-only'
import { SettingField } from '#legacy/features/admin/gateway/components/setting-field'
import { SettingSection } from '#legacy/features/admin/gateway/components/setting-section'
import { ToneBadge } from '#legacy/features/admin/gateway/components/status-badges'
import { TagInput } from '#legacy/features/admin/gateway/components/tag-input'
import { ToggleRow } from '#legacy/features/admin/gateway/components/toggle-row'
import { FetchModels } from '#legacy/features/admin/gateway/components/upstreams-actions'
import type {
  AuthMode,
  KeyHeader,
  Upstream,
  UpstreamInput,
  Vendor,
} from '#legacy/features/admin/gateway/lib/api'
import { formatNumber } from '#legacy/features/admin/gateway/lib/format'
import {
  protocolLabel,
  vendorLabel,
} from '#legacy/features/admin/gateway/lib/localize'
import type { Preset } from '#legacy/features/admin/gateway/lib/provider-catalog'
import {
  PROVIDERS,
  derivedModelsUrl,
  findPreset,
  localizedName,
  presetKeyPage,
  presetModelsUrl,
  presetName,
  presetProtocols,
  switchPreset,
  switchProtocol,
  withBaseUrl,
} from '#legacy/features/admin/gateway/lib/provider-catalog'
import {
  ARK_VENDORS,
  KEY_HEADERS,
  KEY_PLACEHOLDER,
  PROTOCOLS,
  PROTOCOL_PATHS,
  UPSTREAM_DEFAULTS,
  UPSTREAM_KEY_HEADER,
  VENDORS,
  baseUrlCorrection,
  destinationChanged,
  endpointPreview,
  isValidBaseUrl,
  replayReasoningSetting,
  replaysReasoning,
  sameBaseUrl,
} from '#legacy/features/admin/gateway/lib/upstream-schema'

export type UpstreamField = keyof UpstreamInput

/** Base URL placeholder for a custom endpoint. */
const BASE_URL_EXAMPLE = 'https://api.example.com/v1'

/** Translation key under `upstreams.form.keyHeader` of each header option. */
const KEY_HEADER_LABELS: Record<KeyHeader, string> = {
  authorization: 'authorization',
  'api-key': 'apiKey',
  'x-api-key': 'xApiKey',
}

/** Provider families with a hint of their own under `upstreams.form.vendor.hints`. */
const VENDOR_HINTS: Vendor[] = ['deepseek', 'ark', 'byteplus']

const AUTH_MODES: AuthMode[] = ['managed', 'passthrough']

/** Translation key under `upstreams.form` of each field's label. */
export const UPSTREAM_FIELD_LABELS: Partial<Record<UpstreamField, string>> = {
  name: 'name',
  protocol: 'protocol',
  base_url: 'baseUrl',
  models_url: 'modelsUrl',
  api_key: 'apiKey',
  headers: 'headers',
  aliases: 'aliases',
  context_windows: 'contextWindows',
  prices: 'prices',
  currency: 'currency',
  cache_min_tokens: 'cacheMinTokens',
}

export type UpstreamFormProps = {
  draft: UpstreamInput
  /** The saved upstream when editing; its secrets count as kept when left blank. */
  stored?: Upstream
  dirty?: boolean
  onChange: <TField extends UpstreamField>(
    field: TField,
    value: UpstreamInput[TField],
  ) => void
  /**
   * Sets values the form fills in itself, such as a provider's base URL,
   * without marking the fields as visited.
   */
  onFill: (values: Partial<UpstreamInput>) => void
  /** Marks a field as visited so its validation message shows. */
  onBlur: (field: UpstreamField) => void
  /** Translated validation message for a field, once it should be shown. */
  error: (field: UpstreamField) => string | undefined
}

/** Selectable card for one option of a `RadioGroup`. */
function ChoiceCard({
  value,
  title,
  description,
  detail,
}: {
  value: string
  title: React.ReactNode
  description?: React.ReactNode
  /** Monospace line under the description, e.g. an API path. */
  detail?: string
}) {
  const readOnly = useReadOnly()
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/30 has-data-checked:border-primary/40 has-data-checked:bg-primary/[0.04] dark:has-data-checked:bg-primary/[0.08]">
      <RadioGroupItem
        value={value}
        disabled={readOnly}
        className="mt-0.5 data-disabled:opacity-50"
      />
      <span className="grid min-w-0 gap-1">
        <span className="text-sm font-medium">{title}</span>
        {description ? (
          <span className="text-xs leading-5 text-muted-foreground">
            {description}
          </span>
        ) : null}
        {detail ? (
          <code className="truncate font-mono text-[11px] text-muted-foreground">
            {detail}
          </code>
        ) : null}
      </span>
    </label>
  )
}

/** Offers the catalog's address in place of the one in the field above. */
function UseUrlButton({
  label,
  url,
  onClick,
}: {
  label: string
  url: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="flex max-w-full min-w-0 gap-1 justify-self-start text-xs font-medium whitespace-nowrap text-foreground underline underline-offset-4"
      onClick={onClick}
    >
      {label} <code className="min-w-0 truncate font-mono">{url}</code>
    </button>
  )
}

/** Checkbox with a title and a description, clickable as a whole. */
function CheckRow({
  checked,
  onCheckedChange,
  label,
  description,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  label: string
  description: string
}) {
  const readOnly = useReadOnly()
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <Checkbox
        disabled={readOnly}
        checked={checked}
        className="mt-0.5"
        onCheckedChange={(value) => onCheckedChange(value)}
      />
      <span className="grid gap-1">
        <span className="text-sm leading-none font-medium">{label}</span>
        <span className="text-xs leading-5 text-muted-foreground">
          {description}
        </span>
      </span>
    </label>
  )
}

/** The four setting groups of the upstream editor. */
export function UpstreamForm({
  draft,
  stored,
  dirty,
  onChange,
  onFill,
  onBlur,
  error,
}: UpstreamFormProps) {
  const { t, i18n } = useTranslation('gateway')
  const readOnly = useReadOnly()
  const correction = baseUrlCorrection(draft)
  // The stored fields can't tell plans at one address apart, nor a custom
  // endpoint from no choice yet, so what the admin picked is kept here.
  const [preset, setPreset] = React.useState(() => findPreset(draft))
  const [custom, setCustom] = React.useState(Boolean(stored) && !preset)
  const chosen = Boolean(preset) || custom
  const language = i18n.resolvedLanguage
  const plans = preset?.provider.plans ?? []
  const addressChanged = destinationChanged(draft, stored)
  const headersCleared = addressChanged && Boolean(stored?.header_names?.length)
  const preview = endpointPreview(draft)
  const defaultUrl = preset?.plan.protocols[draft.protocol]?.base_url
  const usesDefaultUrl = sameBaseUrl(draft.base_url, defaultUrl ?? '')
  const defaultModelsUrl = usesDefaultUrl
    ? presetModelsUrl(preset, draft.protocol)
    : null
  const planMarked = Boolean(preset?.plan.coding_plan) && draft.coding_plan
  const keyStored = Boolean(stored?.has_api_key)
  const keyInUrl = draft.base_url.includes(KEY_PLACEHOLDER)

  /** Batched into one render, so no render pairs a preset with old values. */
  function choosePreset(next: Preset | undefined) {
    const name = draft.name.trim()
    onFill({
      ...switchPreset(draft, preset, next, stored),
      ...(!stored && (!name || name === presetName(preset, language))
        ? { name: presetName(next, language) }
        : {}),
      // Secrets typed for one provider or plan must not go to the next.
      ...(chosen && presetKeyPage(preset) !== presetKeyPage(next)
        ? {
            api_key: '',
            headers: Object.fromEntries(
              Object.keys(draft.headers).map((header) => [header, '']),
            ),
          }
        : {}),
    })
    setPreset(next)
    setCustom(!next)
  }

  function chooseProvider(id: string) {
    const provider = PROVIDERS.find((item) => item.id === id)
    choosePreset(provider && { provider, plan: provider.plans[0] })
  }

  function changeBaseUrl(url: string) {
    onChange('base_url', url)
    onFill(withBaseUrl(draft, url, draft.protocol, preset, stored))
  }

  const modelsUrlDefault =
    !readOnly && defaultModelsUrl && draft.models_url !== defaultModelsUrl ? (
      <UseUrlButton
        label={t('upstreams.form.modelsUrl.useDefault')}
        url={defaultModelsUrl}
        onClick={() => onChange('models_url', defaultModelsUrl)}
      />
    ) : null
  const vendorField = (
    <SettingField
      label={t('upstreams.form.vendor.label')}
      htmlFor="upstream-vendor"
      description={t(
        VENDOR_HINTS.includes(draft.vendor)
          ? `upstreams.form.vendor.hints.${draft.vendor}`
          : 'upstreams.form.vendor.description',
      )}
    >
      <Select
        value={draft.vendor}
        onValueChange={(value) => {
          const vendor = VENDORS.find((item) => item === value)
          if (!vendor) return
          onChange('vendor', vendor)
          // The header can only be chosen for Generic.
          if (custom && vendor !== 'generic')
            onChange('key_header', UPSTREAM_DEFAULTS.key_header)
        }}
      >
        <SelectTrigger id="upstream-vendor" className="w-full sm:w-72">
          <SelectValue>{vendorLabel(t, draft.vendor)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {VENDORS.map((vendor) => (
            <SelectItem key={vendor} value={vendor}>
              {vendorLabel(t, vendor)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingField>
  )
  // Azure and other complete URLs need it, so Custom shows it by the base URL.
  const appendPathField = (
    <ToggleRow
      id="upstream-append-endpoint-path"
      label={t('upstreams.form.appendEndpointPath.label')}
      description={t('upstreams.form.appendEndpointPath.description')}
      checked={draft.append_endpoint_path}
      onCheckedChange={(enabled) => onChange('append_endpoint_path', enabled)}
    />
  )
  const modelsUrlField = (
    <SettingField
      label={t('upstreams.form.modelsUrl.label')}
      htmlFor="upstream-models-url"
      description={t('upstreams.form.modelsUrl.description')}
      error={error('models_url')}
    >
      <div className="grid gap-1.5">
        <Input
          {...PLAIN_INPUT_PROPS}
          id="upstream-models-url"
          type="url"
          inputMode="url"
          value={draft.models_url ?? ''}
          placeholder={
            draft.append_endpoint_path && isValidBaseUrl(draft.base_url)
              ? derivedModelsUrl(draft.base_url, draft.protocol)
              : undefined
          }
          aria-invalid={Boolean(error('models_url'))}
          className="font-mono"
          onChange={(event) =>
            onChange('models_url', event.target.value || null)
          }
          onBlur={() => onBlur('models_url')}
        />
        {modelsUrlDefault}
      </div>
    </SettingField>
  )
  const keyHeaderField = (
    <SettingField
      label={t('upstreams.form.keyHeader.label')}
      htmlFor="upstream-key-header"
    >
      <Select
        value={draft.key_header}
        disabled={keyInUrl}
        onValueChange={(value) => {
          const header = KEY_HEADERS.find((item) => item === value)
          if (header) onChange('key_header', header)
        }}
      >
        <SelectTrigger id="upstream-key-header" className="w-full sm:w-96">
          <SelectValue>
            {t(
              `upstreams.form.keyHeader.${keyInUrl ? 'inUrl' : KEY_HEADER_LABELS[draft.key_header]}`,
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {KEY_HEADERS.map((header) => (
            <SelectItem key={header} value={header}>
              {t(`upstreams.form.keyHeader.${KEY_HEADER_LABELS[header]}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingField>
  )

  return (
    <div className="grid gap-5">
      <SettingSection
        icon={<GlobeIcon />}
        title={t('upstreams.sections.endpoint.title')}
        description={t('upstreams.sections.endpoint.description')}
        docs="endpoint"
        advanced={
          chosen ? (
            <>
              {custom ? null : appendPathField}
              {modelsUrlField}
              {vendorField}
            </>
          ) : undefined
        }
        advancedInvalid={Boolean(error('models_url'))}
      >
        <SettingField
          label={t('upstreams.form.provider.label')}
          htmlFor="upstream-provider"
          description={
            preset ? (
              <ExternalTextLink
                href={preset.plan.docs_url ?? preset.provider.docs_url}
              >
                {t('upstreams.form.provider.docs')}
              </ExternalTextLink>
            ) : custom ? undefined : (
              t('upstreams.form.provider.description')
            )
          }
        >
          <ProviderPicker
            id="upstream-provider"
            value={preset?.provider.id ?? (custom ? CUSTOM_PROVIDER : null)}
            onChange={chooseProvider}
          />
        </SettingField>
        {preset && plans.length > 1 ? (
          <SettingField
            label={t('upstreams.form.plan.label')}
            description={t(
              draft.coding_plan && !draft.allow_coding_plan
                ? 'upstreams.form.plan.codingPlan'
                : 'upstreams.form.plan.description',
            )}
          >
            <RadioGroup
              key={preset.provider.id}
              value={preset.plan.id}
              aria-label={t('upstreams.form.plan.label')}
              className="grid gap-2 sm:grid-cols-3"
              onValueChange={(value) => {
                const plan = plans.find((item) => item.id === value)
                if (plan) choosePreset({ provider: preset.provider, plan })
              }}
            >
              {plans.map((plan) => (
                <ChoiceCard
                  key={plan.id}
                  value={plan.id}
                  title={localizedName(plan.name, language)}
                />
              ))}
            </RadioGroup>
          </SettingField>
        ) : null}
        {chosen ? (
          <>
            <SettingField
              label={t('upstreams.form.protocol.label')}
              description={t('upstreams.form.protocol.description')}
            >
              {/* Base UI sets the Tab stop from the checked card only on mount,
                  so remount when a preset may have switched the protocol. */}
              <RadioGroup
                key={`${preset?.provider.id}:${preset?.plan.id}`}
                value={draft.protocol}
                aria-label={t('upstreams.form.protocol.label')}
                className="grid gap-2 md:grid-cols-3"
                onValueChange={(value) => {
                  const protocol = PROTOCOLS.find((item) => item === value)
                  if (protocol)
                    onFill(switchProtocol(draft, preset, protocol, stored))
                }}
              >
                {presetProtocols(preset).map((protocol) => (
                  <ChoiceCard
                    key={protocol}
                    value={protocol}
                    title={protocolLabel(t, protocol)}
                    description={t(
                      `upstreams.form.protocol.options.${protocol}`,
                    )}
                    detail={PROTOCOL_PATHS[protocol]}
                  />
                ))}
              </RadioGroup>
            </SettingField>
            <SettingField
              label={t('upstreams.form.baseUrl.label')}
              htmlFor="upstream-base-url"
              description={t(
                !preset
                  ? 'upstreams.form.baseUrl.description'
                  : usesDefaultUrl
                    ? 'upstreams.form.baseUrl.presetDescription'
                    : 'upstreams.form.baseUrl.otherDescription',
              )}
              error={error('base_url')}
            >
              <div className="grid gap-1.5">
                <Input
                  {...PLAIN_INPUT_PROPS}
                  id="upstream-base-url"
                  type="url"
                  inputMode="url"
                  value={draft.base_url}
                  placeholder={defaultUrl || BASE_URL_EXAMPLE}
                  aria-invalid={Boolean(error('base_url'))}
                  className="font-mono"
                  onChange={(event) => changeBaseUrl(event.target.value)}
                  onBlur={() => onBlur('base_url')}
                />
                {preview ? (
                  <p
                    aria-live="polite"
                    className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <CornerDownRightIcon className="size-3.5 shrink-0" />
                    <span className="shrink-0">
                      {t('upstreams.form.baseUrl.preview')}
                    </span>
                    <code
                      className="min-w-0 truncate font-mono text-foreground/80"
                      title={preview}
                    >
                      {preview}
                    </code>
                  </p>
                ) : null}
                {correction && !readOnly ? (
                  <Notice
                    tone="warning"
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => changeBaseUrl(correction.url)}
                      >
                        {t(
                          correction.reason === 'anthropicVersion'
                            ? 'upstreams.form.baseUrl.removeVersion'
                            : 'upstreams.form.baseUrl.correctPath',
                          { url: correction.url },
                        )}
                      </Button>
                    }
                  >
                    <p>{t(`upstreams.form.baseUrl.${correction.reason}`)}</p>
                  </Notice>
                ) : null}
                {/* The correction button already offers the default address. */}
                {!readOnly &&
                defaultUrl &&
                !usesDefaultUrl &&
                correction?.url !== defaultUrl ? (
                  <UseUrlButton
                    label={t('upstreams.form.baseUrl.useDefault')}
                    url={defaultUrl}
                    onClick={() => {
                      changeBaseUrl(defaultUrl)
                      // A catalog address is a base, never a complete request URL.
                      onFill({ append_endpoint_path: true })
                    }}
                  />
                ) : null}
              </div>
            </SettingField>
            {custom ? appendPathField : null}
          </>
        ) : null}
        <SettingField
          label={t('upstreams.form.name.label')}
          htmlFor="upstream-name"
          description={t('upstreams.form.name.description')}
          error={error('name')}
        >
          <Input
            id="upstream-name"
            value={draft.name}
            placeholder={t('upstreams.form.name.placeholder')}
            aria-invalid={Boolean(error('name'))}
            className="sm:max-w-md"
            onChange={(event) => onChange('name', event.target.value)}
            onBlur={() => onBlur('name')}
          />
        </SettingField>
      </SettingSection>

      <SettingSection
        icon={<KeyRoundIcon />}
        title={t('upstreams.sections.credentials.title')}
        description={t('upstreams.sections.credentials.description')}
        docs="credentials"
        advanced={preset && !readOnly ? keyHeaderField : undefined}
      >
        {readOnly ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>
              {t(
                draft.auth_mode === 'passthrough'
                  ? 'upstreams.readOnly.clientKey'
                  : 'upstreams.readOnly.managedKey',
              )}
            </span>
            {draft.coding_plan ? (
              <ToneBadge tone="neutral">
                {t(
                  draft.allow_coding_plan
                    ? 'upstreams.readOnly.codingAllowed'
                    : 'upstreams.readOnly.codingBlocked',
                )}
              </ToneBadge>
            ) : null}
          </div>
        ) : (
          <>
            <SettingField label={t('upstreams.form.authMode.label')}>
              <RadioGroup
                value={draft.auth_mode}
                aria-label={t('upstreams.form.authMode.label')}
                className="grid gap-2 md:grid-cols-2"
                onValueChange={(value) => {
                  const mode = AUTH_MODES.find((item) => item === value)
                  if (mode) onChange('auth_mode', mode)
                }}
              >
                {AUTH_MODES.map((mode) => (
                  <ChoiceCard
                    key={mode}
                    value={mode}
                    title={t(`upstreams.form.authMode.${mode}.title`)}
                    description={t(
                      `upstreams.form.authMode.${mode}.description`,
                      {
                        header: UPSTREAM_KEY_HEADER,
                      },
                    )}
                  />
                ))}
              </RadioGroup>
            </SettingField>
            {custom && draft.vendor === 'generic' ? keyHeaderField : null}
            {draft.auth_mode === 'managed' ? (
              <SettingField
                label={
                  <>
                    {t('upstreams.form.apiKey.label')}
                    {keyStored && !addressChanged ? (
                      <ToneBadge tone="success">
                        {t('upstreams.form.apiKey.stored')}
                      </ToneBadge>
                    ) : null}
                  </>
                }
                htmlFor="upstream-api-key"
                description={
                  <>
                    {t(
                      addressChanged && !draft.api_key.trim()
                        ? 'upstreams.form.apiKey.addressChanged'
                        : keyStored
                          ? 'upstreams.form.apiKey.storedDescription'
                          : 'upstreams.form.apiKey.description',
                    )}
                    {preset ? (
                      <>
                        {' '}
                        <ExternalTextLink href={presetKeyPage(preset)!}>
                          {t('upstreams.form.apiKey.get')}
                        </ExternalTextLink>
                      </>
                    ) : null}
                  </>
                }
                error={error('api_key')}
              >
                <Input
                  {...PLAIN_INPUT_PROPS}
                  id="upstream-api-key"
                  type="password"
                  autoComplete="new-password"
                  value={draft.api_key}
                  placeholder={t(
                    keyStored && !addressChanged
                      ? 'field.storedSecret'
                      : 'upstreams.form.apiKey.placeholder',
                  )}
                  aria-invalid={Boolean(error('api_key'))}
                  className="font-mono sm:max-w-md"
                  onChange={(event) => onChange('api_key', event.target.value)}
                  onBlur={() => onBlur('api_key')}
                />
              </SettingField>
            ) : null}
            <SettingField
              label={t('upstreams.form.headers.label')}
              description={t(
                headersCleared
                  ? 'upstreams.form.headers.addressChanged'
                  : 'upstreams.form.headers.description',
              )}
              error={error('headers')}
            >
              <KeyValueEditor
                value={draft.headers}
                storedKeys={addressChanged ? undefined : stored?.header_names}
                maskValues
                keyPlaceholder={t('upstreams.form.headers.name')}
                valuePlaceholder={t('upstreams.form.headers.value')}
                addLabel={t('upstreams.form.headers.add')}
                aria-invalid={Boolean(error('headers'))}
                onChange={(headers) => onChange('headers', headers)}
              />
            </SettingField>
            <div className="grid gap-3">
              {/* The chosen plan already says so; only consent is left. */}
              {planMarked ? null : (
                <CheckRow
                  checked={draft.coding_plan}
                  label={t('upstreams.form.codingPlan.label')}
                  description={t('upstreams.form.codingPlan.description')}
                  onCheckedChange={(checked) => {
                    onChange('coding_plan', checked)
                    if (!checked) onChange('allow_coding_plan', false)
                  }}
                />
              )}
              {draft.coding_plan ? (
                <Notice
                  tone="warning"
                  className={planMarked ? undefined : 'ml-7'}
                >
                  <p>
                    {t(
                      planMarked
                        ? 'upstreams.form.codingPlan.planWarning'
                        : 'upstreams.form.codingPlan.warning',
                    )}
                  </p>
                  <div className="mt-2">
                    <CheckRow
                      checked={draft.allow_coding_plan}
                      label={t('upstreams.form.codingPlan.allow')}
                      description={t(
                        'upstreams.form.codingPlan.allowDescription',
                      )}
                      onCheckedChange={(checked) =>
                        onChange('allow_coding_plan', checked)
                      }
                    />
                  </div>
                </Notice>
              ) : null}
            </div>
          </>
        )}
      </SettingSection>

      <SettingSection
        icon={<BoxesIcon />}
        title={t('upstreams.sections.models.title')}
        description={t('upstreams.sections.models.description')}
        docs="models"
      >
        <SettingField
          label={t('upstreams.form.models.label')}
          htmlFor="upstream-models"
          description={t('upstreams.form.models.description')}
        >
          <TagInput
            id="upstream-models"
            value={draft.models}
            placeholder={t('upstreams.form.models.placeholder')}
            aria-label={t('upstreams.form.models.label')}
            onChange={(models) => onChange('models', models)}
          />
          {!readOnly ? (
            <FetchModels
              upstream={stored}
              dirty={dirty}
              models={draft.models}
              onChange={(models) => onChange('models', models)}
            />
          ) : null}
          {/* Saved before models_url existed, so the fetch above finds no list. */}
          {stored && !draft.models_url ? modelsUrlDefault : null}
        </SettingField>
        <SettingField
          label={t('upstreams.form.aliases.label')}
          description={t('upstreams.form.aliases.description')}
          error={error('aliases')}
        >
          <KeyValueEditor
            value={draft.aliases}
            keyPlaceholder={t('upstreams.form.aliases.name')}
            valuePlaceholder={t('upstreams.form.aliases.target')}
            addLabel={t('upstreams.form.aliases.add')}
            aria-invalid={Boolean(error('aliases'))}
            onChange={(aliases) => onChange('aliases', aliases)}
          />
        </SettingField>
        <SettingField
          label={t('upstreams.form.contextWindows.label')}
          description={t('upstreams.form.contextWindows.description')}
          error={error('context_windows')}
        >
          <KeyValueEditor
            numeric
            value={draft.context_windows}
            keyPlaceholder={t('upstreams.form.contextWindows.model')}
            valuePlaceholder={t('upstreams.form.contextWindows.tokens')}
            addLabel={t('upstreams.form.contextWindows.add')}
            aria-invalid={Boolean(error('context_windows'))}
            onChange={(windows) => onChange('context_windows', windows)}
          />
        </SettingField>
        <SettingField
          label={t('upstreams.form.prices.label')}
          description={t('upstreams.form.prices.description')}
          error={error('prices')}
        >
          <PriceEditor
            value={draft.prices ?? UPSTREAM_DEFAULTS.prices!}
            aria-invalid={Boolean(error('prices'))}
            onChange={(prices) => onChange('prices', prices)}
          />
        </SettingField>
        <SettingField
          label={t('upstreams.form.currency.label')}
          htmlFor="upstream-currency"
          description={t('upstreams.form.currency.description')}
          error={error('currency')}
        >
          <Input
            {...PLAIN_INPUT_PROPS}
            id="upstream-currency"
            value={draft.currency ?? ''}
            maxLength={16}
            className="sm:max-w-xs"
            aria-invalid={Boolean(error('currency'))}
            onChange={(event) => onChange('currency', event.target.value)}
            onBlur={() => onBlur('currency')}
          />
        </SettingField>
        {draft.coding_plan ? (
          <Notice tone="info">{t('upstreams.form.prices.codingPlan')}</Notice>
        ) : null}
      </SettingSection>

      <SettingSection
        icon={<RouteIcon />}
        title={t('upstreams.sections.routing.title')}
        description={t('upstreams.sections.routing.description')}
        docs="routing"
      >
        <ToggleRow
          id="upstream-enabled"
          label={t('upstreams.form.enabled.label')}
          description={t('upstreams.form.enabled.description')}
          checked={draft.enabled}
          onCheckedChange={(enabled) => onChange('enabled', enabled)}
        />
        <ToggleRow
          id="upstream-failover"
          label={t('upstreams.form.failover.label')}
          description={t('upstreams.form.failover.description')}
          checked={draft.failover ?? false}
          onCheckedChange={(failover) => onChange('failover', failover)}
        />
        <ToggleRow
          id="upstream-gateway-tools"
          label={t('upstreams.form.gatewayTools.label')}
          description={t('upstreams.form.gatewayTools.description')}
          checked={draft.allow_gateway_tools}
          onCheckedChange={(allowed) =>
            onChange('allow_gateway_tools', allowed)
          }
        />
        <ToggleRow
          id="upstream-replay-reasoning"
          label={t('upstreams.form.replayReasoning.label')}
          description={t('upstreams.form.replayReasoning.description')}
          checked={replaysReasoning(draft)}
          onCheckedChange={(checked) =>
            onChange(
              'replay_reasoning',
              replayReasoningSetting(draft.vendor, checked),
            )
          }
        />
        {ARK_VENDORS.includes(draft.vendor) ? (
          <SettingField
            label={t('upstreams.form.cacheMinTokens.label')}
            htmlFor="upstream-cache-min-tokens"
            description={t('upstreams.form.cacheMinTokens.description')}
            unit={t('units.tokens')}
            defaultValue={formatNumber(
              UPSTREAM_DEFAULTS.cache_min_tokens,
              i18n.resolvedLanguage,
            )}
            error={error('cache_min_tokens')}
            className="sm:max-w-xs"
          >
            <NumberInput
              id="upstream-cache-min-tokens"
              value={draft.cache_min_tokens}
              min={0}
              step={1}
              aria-invalid={Boolean(error('cache_min_tokens'))}
              onChange={(tokens) => onChange('cache_min_tokens', tokens)}
              onBlur={() => onBlur('cache_min_tokens')}
            />
          </SettingField>
        ) : null}
      </SettingSection>
    </div>
  )
}
