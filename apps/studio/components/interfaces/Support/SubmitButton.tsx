import type { MouseEventHandler } from 'react'
// End of third-party imports

import { Button, cn } from 'ui'

import { InlineLink } from '@/components/ui/InlineLink'

interface SubmitButtonProps {
  isSubmitting: boolean
  onClick?: MouseEventHandler<HTMLButtonElement>
  className?: string
  descriptionClassName?: string
}

export function SubmitButton({
  isSubmitting,
  onClick,
  className,
  descriptionClassName,
}: SubmitButtonProps) {
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <Button
        variant="primary"
        type="submit"
        size="small"
        block
        disabled={isSubmitting}
        loading={isSubmitting}
        onClick={onClick}
      >
        Send support request
      </Button>
      <p className={cn('text-xs text-foreground-lighter text-balance pr-4', descriptionClassName)}>
        You can also email us at{' '}
        <InlineLink href="mailto:support@openstead.tech" className="font-medium">
          support@openstead.tech
        </InlineLink>
        .
      </p>
    </div>
  )
}
