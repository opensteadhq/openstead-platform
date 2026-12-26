import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'

import { SubmitButton } from '../SubmitButton'

test('links to the Openstead support inbox beside the submit button', () => {
  render(<SubmitButton isSubmitting={false} />)

  expect(screen.getByRole('button', { name: 'Send support request' })).toHaveAttribute(
    'type',
    'submit'
  )
  expect(screen.getByRole('link', { name: 'support@openstead.tech' })).toHaveAttribute(
    'href',
    'mailto:support@openstead.tech'
  )
})
