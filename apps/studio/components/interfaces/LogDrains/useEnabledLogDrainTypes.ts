import { useFlag } from 'common'

import { LOG_DRAIN_TYPES, type LogDrainType } from './LogDrains.constants'

export function useEnabledLogDrainTypes(allowedTypes?: readonly LogDrainType[]) {
  const syslogEnabled = useFlag('syslogLogDrain')

  return LOG_DRAIN_TYPES.filter((t) => {
    if (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' && t.value !== 'webhook')
      return false
    if (allowedTypes && !allowedTypes.includes(t.value)) return false
    if (t.value === 'syslog') return syslogEnabled
    return true
  })
}
