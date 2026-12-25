import { RefreshCwIcon, SearchIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import {
  Button,
  DialogTitle,
  Card,
  cn,
  SidePanel,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { Input } from 'ui-patterns/DataInputs/Input'
import { ShimmeringLoader } from 'ui-patterns/ShimmeringLoader'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { MigrationsEmptyState } from './MigrationsEmptyState'
import { AlertError } from '@/components/ui/AlertError'
import { CodeEditor } from '@/components/ui/CodeEditor/CodeEditor'
import { InlineLink } from '@/components/ui/InlineLink'
import { TableRowNoResults } from '@/components/ui/TableRowNoResults'
import { useMigrationQuery } from '@/data/database/migration-query'
import { DatabaseMigration, useMigrationsQuery } from '@/data/database/migrations-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { DOCS_URL } from '@/lib/constants'
import { formatMigrationVersionLabel, parseMigrationVersion } from '@/lib/migration-utils'
import { SHORTCUT_IDS } from '@/state/shortcuts/registry'
import { useShortcut } from '@/state/shortcuts/useShortcut'

export const Migrations = () => {
  const [search, setSearch] = useState('')
  const [selectedMigration, setSelectedMigration] = useState<DatabaseMigration>()
  const searchInputRef = useRef<HTMLInputElement>(null)

  useShortcut(
    SHORTCUT_IDS.LIST_PAGE_FOCUS_SEARCH,
    () => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    },
    { label: 'Search migrations' }
  )

  useShortcut(SHORTCUT_IDS.LIST_PAGE_RESET_FILTERS, () => setSearch(''))

  const { data: project } = useSelectedProjectQuery()
  const {
    data = [],
    isPending: isLoading,
    isSuccess,
    isError,
    error,
    isFetching,
    refetch,
  } = useMigrationsQuery({
    projectRef: project?.ref,
    connectionString: project?.connectionString,
    projectStatus: project?.status,
  })
  const migrationDetail = useMigrationQuery(
    { projectRef: project?.ref, version: selectedMigration?.version },
    { enabled: !!selectedMigration }
  )
  const selectedSql =
    process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
      ? migrationDetail.data
      : selectedMigration
  const normalizedSearch = search.trim().toLowerCase()
  const migrations =
    normalizedSearch.length === 0
      ? data
      : (data.filter(
          (migration) =>
            migration.version.includes(normalizedSearch) ||
            migration.name?.toLowerCase().includes(normalizedSearch)
        ) ?? [])

  return (
    <>
      {isLoading && (
        <div className="space-y-2">
          <ShimmeringLoader />
          <ShimmeringLoader className="w-3/4" />
          <ShimmeringLoader className="w-1/2" />
        </div>
      )}

      <div>
        <div className="flex justify-end mb-4">
          <Button
            size="tiny"
            icon={<RefreshCwIcon />}
            disabled={isFetching}
            onClick={() => refetch()}
          >
            Refresh migrations
          </Button>
        </div>
        {isError && (
          <AlertError
            projectRef={project?.ref}
            subject="Failed to retrieve migration history for database"
            error={error}
          />
        )}
        {isSuccess && (
          <div>
            {data.length <= 0 && <MigrationsEmptyState />}

            {data.length > 0 && (
              <div className="flex flex-col gap-y-4">
                <Input
                  ref={searchInputRef}
                  size="tiny"
                  placeholder="Search for a migration"
                  value={search}
                  containerClassName="w-full w-52"
                  onChange={(e) => setSearch(e.target.value)}
                  icon={<SearchIcon />}
                />
                <Card>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead key="version" style={{ width: '180px' }}>
                          Version
                        </TableHead>
                        <TableHead key="name">Name</TableHead>
                        <TableHead key="insertedAt">Inserted at (UTC)</TableHead>
                        <TableHead key="buttons" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {migrations.length > 0 ? (
                        migrations.map((migration) => {
                          const versionDayjs = parseMigrationVersion(migration.version)
                          const label = formatMigrationVersionLabel(migration.version)
                          const insertedAt = versionDayjs ? versionDayjs.toISOString() : undefined

                          return (
                            <TableRow key={migration.version}>
                              <TableCell>{migration.version}</TableCell>
                              <TableCell
                                className={cn(
                                  (migration?.name ?? '').length === 0 && 'text-foreground-lighter!'
                                )}
                              >
                                {migration?.name ?? 'Name not available'}
                              </TableCell>
                              <TableCell>
                                <Tooltip>
                                  <TooltipTrigger>
                                    {insertedAt ? (
                                      <TimestampInfo
                                        className="text-sm"
                                        label={label}
                                        utcTimestamp={insertedAt}
                                      />
                                    ) : (
                                      <p className="text-foreground-lighter">Unknown</p>
                                    )}
                                  </TooltipTrigger>
                                  {!insertedAt && (
                                    <TooltipContent side="right" className="w-64 text-center">
                                      This migration was not generated via the{' '}
                                      <InlineLink
                                        href={`${DOCS_URL}/guides/deployment/database-migrations`}
                                      >
                                        Openstead CLI
                                      </InlineLink>{' '}
                                      and hence we're unable to parse when this migration was
                                      inserted at.
                                    </TooltipContent>
                                  )}
                                </Tooltip>
                              </TableCell>
                              <TableCell align="right">
                                <Button onClick={() => setSelectedMigration(migration)}>
                                  View migration SQL
                                </Button>
                              </TableCell>
                            </TableRow>
                          )
                        })
                      ) : (
                        <TableRowNoResults colSpan={4} search={search} />
                      )}
                    </TableBody>
                  </Table>
                </Card>
              </div>
            )}
          </div>
        )}
      </div>

      <SidePanel
        size="large"
        visible={selectedMigration !== undefined}
        header={<DialogTitle>Migration: {selectedMigration?.version}</DialogTitle>}
        onCancel={() => setSelectedMigration(undefined)}
        customFooter={
          <div className="flex items-center justify-end p-4 border-t">
            <Button onClick={() => setSelectedMigration(undefined)}>Close</Button>
          </div>
        }
      >
        <div className="h-full">
          <div className="relative h-full">
            {selectedMigration && migrationDetail.isError && (
              <AlertError
                projectRef={project?.ref}
                subject="Failed to retrieve migration SQL"
                error={migrationDetail.error}
                additionalActions={<Button onClick={() => migrationDetail.refetch()}>Retry</Button>}
              />
            )}
            {selectedMigration &&
              process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
              migrationDetail.isPending && <ShimmeringLoader />}
            {selectedMigration &&
              !migrationDetail.isError &&
              (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING !== 'true' ||
                migrationDetail.isSuccess) &&
              ((selectedSql?.statements?.length ?? 0) > 0 ? (
                <CodeEditor
                  key={`${project?.ref}-${selectedMigration.version}`}
                  isReadOnly
                  id={selectedMigration.version}
                  language="pgsql"
                  value={(selectedSql?.statements ?? []).join(';\n')}
                />
              ) : (
                <Admonition
                  type="note"
                  title="SQL is not available for this migration"
                  description="Open the original local migration file to inspect its SQL."
                />
              ))}
          </div>
        </div>
      </SidePanel>
    </>
  )
}
