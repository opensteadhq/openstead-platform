import '@/styles/globals.css'
import '@/styles/fonts.css'

import { createRoot } from 'react-dom/client'

import { PasskeyCheck } from './passkey-check.component'

createRoot(document.getElementById('root')!).render(<PasskeyCheck />)
