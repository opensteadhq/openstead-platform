import { Document, Page, Path, Svg, Text, View } from '@react-pdf/renderer'
import dayjs from 'dayjs'
import type { Snapshot } from 'valtio'

import { type QueryResult } from '../types'
import { NotebookPdfMarkdown } from './NotebookPdfMarkdown'
import { NotebookPdfQueryCell } from './NotebookPdfQueryCell'
import { pdfStyles } from './theme'
import { isQueryCell, type Cell } from '@/data/content/notebooks/notebook-schema'

interface NotebookPdfDocumentProps {
  name: string
  projectName?: string
  cells: readonly Snapshot<Cell>[]
  results: ReadonlyMap<string, QueryResult>
}

function SupabaseLogoMark() {
  return (
    <Svg viewBox="0 0 32 32" style={pdfStyles.headerLogoMark}>
      <Path
        d="M25 3H11a8 8 0 0 0-8 8v10a8 8 0 0 0 8 8h14v-6H11a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2h14V3Z M23 13h6v6h-6z"
        fill="#0d0d0d"
      />
    </Svg>
  )
}

export function NotebookPdfDocument({
  name,
  projectName,
  cells,
  results,
}: NotebookPdfDocumentProps) {
  const exportedDate = dayjs().format('MMM D, YYYY')

  return (
    <Document title={name}>
      <Page size="A4" style={pdfStyles.page}>
        <View style={pdfStyles.headerBanner}>
          <View style={pdfStyles.headerLeft}>
            <View style={pdfStyles.headerLogoRow}>
              <SupabaseLogoMark />
              <Text style={pdfStyles.headerLogoText}>Openstead</Text>
            </View>
            <Text style={pdfStyles.headerLabel}>EXPLORER NOTEBOOK</Text>
          </View>
          <View style={pdfStyles.headerRight}>
            <Text style={pdfStyles.headerTitle}>{name}</Text>
            <Text style={pdfStyles.headerMeta}>Exported {exportedDate}</Text>
            {projectName !== undefined && (
              <Text style={pdfStyles.headerMeta}>Project: {projectName}</Text>
            )}
          </View>
        </View>
        <View style={pdfStyles.headerRule} />

        {cells.map((cell) =>
          isQueryCell(cell) ? (
            <NotebookPdfQueryCell key={cell._id} cell={cell} result={results.get(cell._id)} />
          ) : (
            <NotebookPdfMarkdown key={cell._id} markdown={cell.text} />
          )
        )}
      </Page>
    </Document>
  )
}
