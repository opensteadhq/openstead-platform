import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { AlertError } from '@/components/ui/AlertError'
import { DataGridResults } from '@/components/ui/DataGridResults'
import { useSqlHistoryQuery } from '@/data/sql/sql-history-query'
import { useProjectRef } from '@/hooks/misc/routeParams'
export const QueryHistory = () => {
  const projectRef = useProjectRef()
  const { data, isPending, isError, error } = useSqlHistoryQuery(projectRef, true)
  if (isPending) return <GenericSkeletonLoader />
  if (isError)
    return (
      <AlertError
        error={error}
        subject="Failed to retrieve query history"
        projectRef={projectRef}
      />
    )
  if (data.length === 0)
    return (
      <p className="p-4 text-sm text-foreground-light">
        Run a query to see its history here. Only your last 100 runs are retained.
      </p>
    )
  return <DataGridResults rows={data} />
}
