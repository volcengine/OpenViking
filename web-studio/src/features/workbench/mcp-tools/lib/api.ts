import { client } from '#/gen/ov-client/client.gen'
import { getOvResult } from '#/shared/api/ov-client'

export type McpToolSettings = {
  availableTools: string[]
  deploymentDefault: string[] | null
  effective: string[] | null
  override: string[] | null
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null
  }
  return value.filter((item): item is string => typeof item === 'string')
}

function normalize(result: unknown): McpToolSettings {
  const record = readRecord(result)
  return {
    availableTools: readStringArray(record.available_tools) ?? [],
    deploymentDefault: readStringArray(record.deployment_default),
    effective: readStringArray(record.effective),
    override: readStringArray(record.override),
  }
}

const SETTINGS_URL = '/api/v1/user-settings/mcp'

export async function getMcpToolSettings(): Promise<McpToolSettings> {
  const result = await getOvResult<unknown>(
    client.get({ responseType: 'json', url: SETTINGS_URL }),
  )
  return normalize(result)
}

export async function patchMcpToolSettings(
  visibleTools: string[],
): Promise<McpToolSettings> {
  const result = await getOvResult<unknown>(
    client.patch({
      body: { visible_tools: visibleTools },
      responseType: 'json',
      url: SETTINGS_URL,
    }),
  )
  return normalize(result)
}

export async function clearMcpToolSettings(): Promise<McpToolSettings> {
  const result = await getOvResult<unknown>(
    client.delete({ responseType: 'json', url: SETTINGS_URL }),
  )
  return normalize(result)
}
