import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useFlag } from 'common'
import dayjs from 'dayjs'
import { useCallback, useMemo, useState } from 'react'

import { useFillTimeseriesSorted } from './useFillTimeseriesSorted'
import { useLogsUrlState } from './useLogsUrlState'
import useTimeseriesUnixToIso from './useTimeseriesUnixToIso'
import {
  getDefaultHelper,
  LogsTableName,
  PREVIEWER_DATEPICKER_HELPERS,
} from '@/components/interfaces/Settings/Logs/Logs.constants'
import type {
  Count,
  EventChart,
  EventChartData,
  Filters,
  LogData,
  Logs,
  LogsEndpointParams,
} from '@/components/interfaces/Settings/Logs/Logs.types'
import {
  genChartQuery,
  genCountQuery,
  genDefaultQuery,
} from '@/components/interfaces/Settings/Logs/Logs.utils'
import {
  genChartQueryOtel,
  genCountQueryOtel,
  genDefaultQueryOtel,
  mapOtelPreviewRow,
} from '@/components/interfaces/Settings/Logs/Logs.utils.otel'
import { getProjectAuthLogs } from '@/data/auth/auth-logs-query'
import { executeAnalyticsSql } from '@/data/logs/execute-analytics-sql'
import { getLegacyEdgeRuntimeLogs } from '@/data/logs/legacy-edge-runtime-logs'
import { logsAllEndpointUrl, pickLogsQueryBuilder } from '@/data/logs/logs-endpoint'

interface LogsPreviewHook {
  logData: LogData[]
  error: string | Object | null
  newCount: number
  isSuccess: boolean
  isLoading: boolean
  isLoadingOlder: boolean
  filters: Filters
  params: LogsEndpointParams
  oldestTimestamp?: string
  eventChartData: EventChartData[]
  loadOlder: () => void
  refresh: () => void
}

function useLogsPreview({
  projectRef,
  table,
  filterOverride,
  limit,
}: {
  projectRef: string
  table: LogsTableName
  filterOverride?: Filters
  limit?: number
}): LogsPreviewHook {
  const isNativeEdge =
    process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
    [LogsTableName.FUNCTIONS, LogsTableName.FN_EDGE].includes(table)
  const defaultHelper = getDefaultHelper(PREVIEWER_DATEPICKER_HELPERS)
  const [latestRefresh, setLatestRefresh] = useState(new Date().toISOString())

  // When on, query the OTEL endpoint instead of BigQuery. logsAllEndpointUrl is
  // inlined in each queryFn (not hoisted) so useOtel stays the only query dep.
  const useOtel = useFlag('otelLegacyLogs')

  const {
    timestampStart: urlTimestampStart,
    timestampEnd: urlTimestampEnd,
    filters: urlFilters,
    search,
  } = useLogsUrlState()

  const timestampStart = useMemo(
    () => urlTimestampStart || defaultHelper.calcFrom(),
    [urlTimestampStart, defaultHelper]
  )
  const timestampEnd = useMemo(
    () => urlTimestampEnd || defaultHelper.calcTo(),
    [urlTimestampEnd, defaultHelper]
  )

  const mergedFilters = useMemo(
    () => ({
      ...urlFilters,
      ...filterOverride,
      ...(search ? { search_query: search } : {}),
    }),
    [JSON.stringify(urlFilters), JSON.stringify(filterOverride), search]
  )

  const defaultSql = useMemo(
    () =>
      pickLogsQueryBuilder(useOtel, genDefaultQueryOtel, genDefaultQuery)(
        table,
        mergedFilters,
        limit
      ),
    [useOtel, table, mergedFilters, limit]
  )

  const params: LogsEndpointParams = useMemo(
    () => ({
      iso_timestamp_start: timestampStart,
      iso_timestamp_end: timestampEnd,
      sql: defaultSql,
    }),
    [timestampStart, timestampEnd, defaultSql]
  )

  const queryKey = useMemo(
    () => [
      'projects',
      projectRef,
      'logs',
      params,
      defaultSql,
      { otel: useOtel, isNativeEdge },
      table,
      mergedFilters,
      limit,
    ],
    [projectRef, params, defaultSql, useOtel, table, mergedFilters, limit, isNativeEdge]
  )

  const {
    data,
    isSuccess,
    isLoading,
    isRefetching,
    error: rqError,
    fetchNextPage,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey,
    queryFn: async ({ signal, pageParam }) => {
      const data = isNativeEdge
        ? await getLegacyEdgeRuntimeLogs({
            projectRef,
            table,
            start: params.iso_timestamp_start ?? '',
            end: params.iso_timestamp_end ?? '',
            before: pageParam,
            filters: mergedFilters,
            limit,
            signal,
          })
        : process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
            table === LogsTableName.AUTH
          ? await getProjectAuthLogs({
              projectRef,
              start: params.iso_timestamp_start ?? '',
              end: params.iso_timestamp_end ?? '',
              before: pageParam,
              filters: mergedFilters,
              limit,
              signal,
            })
          : await executeAnalyticsSql({
              projectRef,
              endpoint: logsAllEndpointUrl(useOtel),
              sql: defaultSql,
              iso_timestamp_start: params.iso_timestamp_start ?? '',
              iso_timestamp_end: (pageParam || params.iso_timestamp_end) ?? '',
              method: 'get',
              signal,
            })
      const logs = data as unknown as Logs
      if (
        useOtel &&
        !(
          isNativeEdge ||
          (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
            table === LogsTableName.AUTH)
        ) &&
        logs?.result
      ) {
        return { ...logs, result: logs.result.map(mapOtelPreviewRow) } as Logs
      }
      return logs
    },
    refetchOnWindowFocus: false,
    initialPageParam: undefined as string | undefined,
    getNextPageParam(lastPage) {
      if ((lastPage.result?.length ?? 0) === 0) {
        return undefined
      }
      if (
        isNativeEdge ||
        (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
          table === LogsTableName.AUTH)
      ) {
        const row = lastPage.result.at(-1)!
        return `${row.timestamp}:${row.id}`
      }
      const len = lastPage.result.length
      const { timestamp: tsLimit }: LogData = lastPage.result[len - 1]
      const isoTsLimit = dayjs.utc(Number(tsLimit / 1000)).toISOString()
      return isoTsLimit
    },
  })

  const { logData, error, oldestTimestamp } = useMemo(() => {
    let logData: LogData[] = []
    let error: null | string | object = rqError ? (rqError as any).message : null

    data?.pages?.forEach((response) => {
      if (response?.result) {
        logData = [...logData, ...response.result]
      }
      if (!error && response?.error) {
        error = response.error
      }
    })

    const oldestTimestamp = logData.length > 0 ? logData[logData.length - 1]?.timestamp : undefined

    return { logData, error, oldestTimestamp }
  }, [data?.pages, rqError])

  const countQuerySql = useMemo(
    () => pickLogsQueryBuilder(useOtel, genCountQueryOtel, genCountQuery)(table, mergedFilters),
    [useOtel, table, mergedFilters]
  )
  const countQueryKey = useMemo(
    () => [
      'projects',
      projectRef,
      'logs-count',
      {
        projectRef,
        sql: countQuerySql,
        iso_timestamp_start: latestRefresh,
        iso_timestamp_end: timestampEnd,
        table,
        mergedFilters,
        otel: useOtel,
        isNativeEdge,
      },
    ],
    [
      projectRef,
      countQuerySql,
      latestRefresh,
      timestampEnd,
      table,
      mergedFilters,
      useOtel,
      isNativeEdge,
    ]
  )

  const { data: countData } = useQuery({
    queryKey: countQueryKey,
    queryFn: async ({ signal }) => {
      const data = isNativeEdge
        ? await getLegacyEdgeRuntimeLogs({
            projectRef,
            table,
            kind: 'count',
            start: latestRefresh,
            end: timestampEnd ?? '',
            filters: mergedFilters,
            signal,
          })
        : process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
            table === LogsTableName.AUTH
          ? await getProjectAuthLogs({
              projectRef,
              kind: 'count',
              start: latestRefresh,
              end: timestampEnd ?? '',
              filters: mergedFilters,
              signal,
            })
          : await executeAnalyticsSql({
              projectRef,
              endpoint: logsAllEndpointUrl(useOtel),
              sql: countQuerySql,
              iso_timestamp_start: latestRefresh,
              iso_timestamp_end: timestampEnd ?? '',
              method: 'get',
              signal,
            })
      return data as unknown as Count
    },
    refetchOnWindowFocus: false,
    refetchInterval: 60000,
    enabled: !error && data && data?.pages?.length > 0 ? true : false,
  })

  const newCount = countData?.result?.[0]?.count ?? 0

  const chartQuery = useMemo(
    () =>
      pickLogsQueryBuilder(useOtel, genChartQueryOtel, genChartQuery)(table, params, mergedFilters),
    [useOtel, table, params, mergedFilters]
  )
  const chartQueryKey = useMemo(
    () => [
      'projects',
      projectRef,
      'logs-chart',
      {
        projectRef,
        sql: chartQuery,
        iso_timestamp_start: timestampStart,
        iso_timestamp_end: timestampEnd,
        otel: useOtel,
        isNativeEdge,
        table,
        mergedFilters,
      },
    ],
    [
      projectRef,
      chartQuery,
      timestampStart,
      timestampEnd,
      useOtel,
      table,
      mergedFilters,
      isNativeEdge,
    ]
  )

  const { data: eventChartResponse, refetch: refreshEventChart } = useQuery({
    queryKey: chartQueryKey,
    queryFn: async ({ signal }) => {
      const data = isNativeEdge
        ? await getLegacyEdgeRuntimeLogs({
            projectRef,
            table,
            kind: 'chart',
            start: timestampStart,
            end: timestampEnd ?? '',
            filters: mergedFilters,
            signal,
          })
        : process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
            table === LogsTableName.AUTH
          ? await getProjectAuthLogs({
              projectRef,
              kind: 'chart',
              start: timestampStart,
              end: timestampEnd ?? '',
              filters: mergedFilters,
              signal,
            })
          : await executeAnalyticsSql({
              projectRef,
              endpoint: logsAllEndpointUrl(useOtel),
              sql: chartQuery,
              iso_timestamp_start: timestampStart,
              iso_timestamp_end: timestampEnd ?? '',
              method: 'get',
              signal,
            })
      return data as unknown as EventChart
    },
    refetchOnWindowFocus: false,
  })

  const refresh = useCallback(async () => {
    setLatestRefresh(new Date().toISOString())
    refreshEventChart()
    refetch()
  }, [refetch, refreshEventChart])

  const normalizedEventChartData = useTimeseriesUnixToIso(
    eventChartResponse?.result ?? [],
    'timestamp'
  )

  const { data: eventChartData, error: eventChartError } = useFillTimeseriesSorted({
    data: normalizedEventChartData,
    timestampKey: 'timestamp',
    valueKey: 'count',
    defaultValue: 0,
    startDate: timestampStart,
    endDate: timestampEnd ?? new Date().toISOString(),
  })

  return {
    newCount,
    logData,
    isSuccess,
    isLoading: isLoading || isRefetching,
    isLoadingOlder: isFetchingNextPage,
    error: error || eventChartError,
    filters: mergedFilters,
    params,
    oldestTimestamp: oldestTimestamp ? String(oldestTimestamp) : undefined,
    eventChartData,
    refresh,
    loadOlder: () => fetchNextPage(),
  }
}
export default useLogsPreview
