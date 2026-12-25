export function DevToolbarLogo({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 32 32"
      fill="none"
      width={16}
      height={16}
      aria-hidden="true"
      className={className}
    >
      <path
        d="M25 3H11a8 8 0 0 0-8 8v10a8 8 0 0 0 8 8h14v-6H11a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2h14V3Z"
        fill="currentColor"
      />
      <path d="M23 13h6v6h-6z" fill="currentColor" />
    </svg>
  )
}
