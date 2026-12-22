import { safeSql, type SafeSqlFragment } from '@supabase/pg-meta'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { IS_PLATFORM, useParams } from 'common'
import { useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'

import type { PotentialIssues } from './SQLEditor.types'
import {
  analyzeQueryIssues,
  buildExecuteParams,
  getQueryErrorTelemetry,
  getResultSize,
  hasBlockingIssues,
  resolveConnectionString,
  shouldAutoGenerateTitle,
} from './SQLEditor.utils'
import { useSQLEditorContext } from './SQLEditorContext'
import { databaseEventTriggersQueryOptions } from '@/data/database-event-triggers/database-event-triggers-query'
import { isValidConnString, unguarded } from '@/data/fetchers'
import { lintKeys } from '@/data/lint/keys'
import { useReadReplicasQuery } from '@/data/read-replicas/replicas-query'
import { executeSql, useExecuteSqlMutation } from '@/data/sql/execute-sql-mutation'
import { sqlHistoryKeys } from '@/data/sql/sql-history-query'
import { useOrgAiOptInLevel } from '@/hooks/misc/useOrgOptedIntoAi'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { useGrant } from '@/lib/grants'
import { useTrack } from '@/lib/telemetry/track'
import { useDatabaseSelectorStateSnapshot } from '@/state/database-selector'
import { useGetImpersonatedRoleState } from '@/state/role-impersonation-state'
import { useSqlEditorSessionSnapshot } from '@/state/sql-editor/sql-editor-session-state'
import { getSqlEditorV2StateSnapshot } from '@/state/sql-editor/sql-editor-state'

type UseSqlEditorExecutionArgs = {
  id: string
  isDiffOpen: boolean
  hasSelection: boolean
  setAiTitle: (id: string, sql: string) => void
}

export function useSqlEditorExecution({
  id,
  isDiffOpen,
  hasSelection,
  setAiTitle,
}: UseSqlEditorExecutionArgs) {
  const { ref } = useParams()
  const { editor, clearPendingRunRefocus, refocusEditorAfterRunIfNeeded } = useSQLEditorContext()

  const { data: project } = useSelectedProjectQuery()
  const queryClient = useQueryClient()
  const track = useTrack()
  const sessionSnap = useSqlEditorSessionSnapshot()
  const limit = sessionSnap.limit
  const databaseSelectorState = useDatabaseSelectorStateSnapshot()
  const getImpersonatedRoleState = useGetImpersonatedRoleState()
  const { aiOptInLevel } = useOrgAiOptInLevel()

  const { data: databases } = useReadReplicasQuery(
    { projectRef: ref },
    { enabled: isValidConnString(project?.connectionString) }
  )
  const readGrant = useGrant(
    'POST /platform/pg-meta/{ref}/query',
    { projectRef: project?.ref },
    { variant: 'read' }
  )
  const { data: eventTriggers } = useQuery(
    databaseEventTriggersQueryOptions(
      {
        projectRef: project?.ref,
        connectionString: project?.connectionString,
        grant: readGrant.grant,
      },
      { enabled: isValidConnString(project?.connectionString) }
    )
  )

  const [potentialIssues, setPotentialIssues] = useState<PotentialIssues>()

  // The editor line the submitted SQL starts on, captured at submit: by the time an error comes
  // back the user may have moved the selection, and Postgres reports `LINE` relative to what ran.
  const runStartLineRef = useRef(1)

  const runningQueryId = useRef<string | undefined>(undefined)
  const { mutate: execute, isPending: isExecuting } = useExecuteSqlMutation({
    onSuccess(data, vars) {
      runningQueryId.current = undefined
      queryClient.invalidateQueries({ queryKey: sqlHistoryKeys.list(vars.projectRef) })
      const rowCount = Array.isArray(data.result) ? data.result.length : 0
      track(
        'sql_editor_query_completed',
        {
          source: 'database',
          result: 'success',
          resultSize: getResultSize(rowCount, vars.autoLimit),
        },
        { project: vars.projectRef }
      )

      if (id) {
        sessionSnap.addResult(id, data.result, vars.autoLimit)
      }

      // revalidate lint query
      queryClient.invalidateQueries({ queryKey: lintKeys.lint(ref) })
      refocusEditorAfterRunIfNeeded()
    },
    onError(error, vars) {
      runningQueryId.current = undefined
      queryClient.invalidateQueries({ queryKey: sqlHistoryKeys.list(vars.projectRef) })
      track(
        'sql_editor_query_completed',
        { source: 'database', result: 'error', ...getQueryErrorTelemetry(error) },
        { project: vars.projectRef }
      )

      if (id) {
        editor.highlightErrorLine(error, runStartLineRef.current)
        sessionSnap.addResultError(id, error, vars.autoLimit)
      }

      refocusEditorAfterRunIfNeeded()
    },
  })

  const executeQuery = useCallback(
    async (sql: SafeSqlFragment, force: boolean = false) => {
      if (
        isExecuting &&
        runningQueryId.current &&
        project &&
        readGrant.grant &&
        process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
      ) {
        try {
          await executeSql({
            projectRef: project.ref,
            sql: safeSql`select 1`,
            sqlOrigin: 'studio',
            queryName: 'cancel-editor-query',
            executionId: runningQueryId.current,
            grant: readGrant.grant,
          })
        } catch {
          toast.error('Unable to cancel query. It may have already finished.')
        }
        return
      }
      if (isDiffOpen) {
        clearPendingRunRefocus()
        return
      }

      if (!editor.isReady() || isExecuting || project === undefined) {
        clearPendingRunRefocus()
        return
      }

      const issues = analyzeQueryIssues(sql, eventTriggers)

      if (hasBlockingIssues(issues, force)) {
        setPotentialIssues(issues)
        return
      }

      // use the latest state for the title-generation check
      const snippet = getSqlEditorV2StateSnapshot().snippets[id]
      if (
        process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING !== 'true' &&
        shouldAutoGenerateTitle({
          aiOptInLevel,
          snippetName: snippet?.snippet.name,
          isPlatform: IS_PLATFORM,
        })
      ) {
        // Intentionally don't await title gen (lazy)
        setAiTitle(id, sql)
      }

      editor.clearHighlights()

      const impersonatedRoleState = getImpersonatedRoleState()
      const connectionString = resolveConnectionString(
        databases,
        databaseSelectorState.selectedDatabaseId
      )
      if (!isValidConnString(connectionString)) {
        clearPendingRunRefocus()
        return toast.error('Unable to run query: Connection string is missing')
      }

      runStartLineRef.current = hasSelection ? (editor.getSelectionStartLine() ?? 1) : 1

      runningQueryId.current = crypto.randomUUID()
      execute({
        executionId: runningQueryId.current,
        ...buildExecuteParams({
          sql,
          limit,
          connectionString,
          projectRef: project.ref,
          impersonatedRoleState,
        }),
        handleError: (error) => {
          throw error
        },
        grant: unguarded.migrating,
      })

      track('sql_editor_query_run_button_clicked', { source: 'database', hasSelection })
    },
    [
      editor,
      readGrant.grant,
      clearPendingRunRefocus,
      isDiffOpen,
      id,
      isExecuting,
      project,
      aiOptInLevel,
      execute,
      getImpersonatedRoleState,
      setAiTitle,
      databaseSelectorState.selectedDatabaseId,
      databases,
      eventTriggers,
      limit,
      hasSelection,
      track,
    ]
  )

  const resetPotentialIssues = useCallback(() => setPotentialIssues(undefined), [])

  return { executeQuery, isExecuting, potentialIssues, resetPotentialIssues }
}
