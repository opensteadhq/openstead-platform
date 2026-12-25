import { LOCAL_STORAGE_KEYS } from 'common'

import { useLocalStorageQuery } from './useLocalStorage'
import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useProfile } from '@/lib/profile'

export const useLastVisitedOrganization = () => {
  const { profile, isLoading: isLoadingProfile, isSuccess: isSuccessProfile } = useProfile()
  const [
    lastVisitedOrganization,
    setLastVisitedOrganization,
    { isLoading: isLoadingLocalStorage, isSuccess: isSuccessLocalStorage },
  ] = useLocalStorageQuery(LOCAL_STORAGE_KEYS.LAST_VISITED_ORGANIZATION(profile?.id), '')

  const {
    data: organizations,
    isSuccess: organizationsLoaded,
    isPending: organizationsPending,
  } = useOrganizationsQuery()
  const validOrganization = organizationsLoaded
    ? (organizations?.find((organization) => organization.slug === lastVisitedOrganization)?.slug ??
      organizations?.[0]?.slug)
    : undefined

  const isSuccess = isSuccessProfile && isSuccessLocalStorage && organizationsLoaded
  const isPending = isLoadingProfile || isLoadingLocalStorage || organizationsPending

  return {
    isSuccess,
    isPending,
    lastVisitedOrganization: isSuccess ? validOrganization : undefined,
    setLastVisitedOrganization,
  }
}
