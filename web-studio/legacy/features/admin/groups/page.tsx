import { UserGroups } from '#legacy/features/admin/groups/components/user-groups'
import { UserManagementPanel } from '#legacy/features/admin/users/page'
import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'
import { resolveStudioManagementCapabilities } from '#legacy/features/connection/lib/studio-permissions'

export function UserGroupsRoute() {
  const { connection, connectionRole, isConnectionRoleLoading, serverMode } =
    useAppConnection()
  const { canManageUsers } = resolveStudioManagementCapabilities({
    hasControlCredential: Boolean(connection.adminApiKey.trim()),
    isRoleLoading: isConnectionRoleLoading,
    role: connectionRole,
    serverMode,
  })
  if (!canManageUsers) return <UserManagementPanel />
  return (
    <UserGroups
      connection={{
        accountId: connection.accountId,
        apiKey: connection.adminApiKey,
        baseUrl: connection.baseUrl,
        userId: connection.userId,
      }}
    />
  )
}
