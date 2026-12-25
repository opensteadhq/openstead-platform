import { CheckCircle, FlaskConical, LifeBuoy, MessagesSquare, ScrollText } from 'lucide-react'

export const primaryLinks = [
  {
    featherIcon: LifeBuoy,
    text: 'Need some help?',
    ctaLabel: 'Contact support',
    url: '/support/new',
  },
  {
    featherIcon: FlaskConical,
    text: 'Latest product updates?',
    ctaLabel: 'See Changelog',
    url: 'https://openstead.tech/changelog',
  },
  {
    featherIcon: CheckCircle,
    text: "Something's not right?",
    ctaLabel: 'Check system status',
    url: '/api/status-page',
  },
]

export const linkCells = [
  { label: 'System status', url: '/api/status-page' },
  { label: 'Product updates', url: 'https://openstead.tech/changelog', icon: ScrollText },
  { label: 'Contact support', url: '/support/new', icon: MessagesSquare },
]

export const secondaryLinks = [
  {
    title: 'Contributing',
    url: 'https://github.com/opensteadhq/openstead-platform/blob/openstead/apps/docs/DEVELOPERS.md',
  },
  {
    title: 'Author Styleguide',
    url: 'https://github.com/opensteadhq/openstead-platform/blob/openstead/apps/docs/CONTRIBUTING.md',
  },
  { title: 'Open Source', url: 'https://github.com/opensteadhq' },
  { title: 'Community', url: 'https://github.com/opensteadhq/openstead-platform/discussions' },
]
