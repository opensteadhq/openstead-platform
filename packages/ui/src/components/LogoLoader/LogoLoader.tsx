import styles from './loading-anim.module.css'

const LogoLoader = () => (
  <div className="w-full h-full flex flex-col items-center justify-center">
    <div>
      <svg
        width="60"
        height="60"
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label="Loading Openstead"
        className={styles['loading']}
      >
        <path
          d="M25 3H11a8 8 0 0 0-8 8v10a8 8 0 0 0 8 8h14v-6H11a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2h14V3Z M23 13h6v6h-6z"
          stroke="currentColor"
          strokeWidth={1.25}
          strokeLinecap="round"
        />
      </svg>
    </div>
  </div>
)

export default LogoLoader
