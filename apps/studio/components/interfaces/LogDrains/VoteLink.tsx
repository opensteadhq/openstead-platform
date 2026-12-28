export const VoteLink = () => {
  return (
    <div className="flex items-center justify-center gap-1.5 text-sm">
      <p className="text-foreground-light">
        Don't see your preferred drain?{' '}
        <a
          href="mailto:support@openstead.tech?subject=Log%20drain%20destination%20request"
          className="text-foreground underline underline-offset-2 decoration-foreground-muted hover:decoration-foreground transition-all"
          target="_blank"
          rel="noreferrer noopener"
        >
          Request a destination
        </a>
      </p>
    </div>
  )
}
