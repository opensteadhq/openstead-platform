import { sql } from './database.ts'
import { productionNetwork } from './production-network.ts'

export function runtimeProjectScope(column: string) {
  return sql`${sql(column)} <> all(string_to_array(${productionNetwork.OPENSTEAD_RUNTIME_EXCLUDED_PROJECTS}, ','))`
}
