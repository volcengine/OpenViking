import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'
import { useStudioService } from '#legacy/features/connection/hooks/use-studio-service'
import { isHostedProvider } from '#legacy/shared/lib/studio-service'
import { Navigate } from '@tanstack/react-router'

export function MemoriesRedirect() {
  const { connection } = useAppConnection()
  const { provider } = useStudioService()
  const uri = isHostedProvider(provider)
    ? 'viking://~/memories/'
    : `viking://user/${connection.userId}/memories/`
  return <Navigate replace to="/filesystem" search={{ uri, upload: false }} />
}
