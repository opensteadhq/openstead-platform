import { useFlag } from 'common'

export const useShowPostgresUpgradeLogs = () => {
  return (
    useFlag('showPostgresUpgradeLogs') ||
    process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
  )
}
