import { useFlag } from 'common'

import { LOG_DRAIN_TYPES, type LogDrainType } from './LogDrains.constants'

export function useEnabledLogDrainTypes(allowedTypes?: readonly LogDrainType[]) {
  const syslogEnabled = useFlag('syslogLogDrain')

  return LOG_DRAIN_TYPES.filter((t) => {
    if (allowedTypes && !allowedTypes.includes(t.value)) return false
    if (t.value === 'syslog') return syslogEnabled
    return true
  })
}
