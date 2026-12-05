export function Logo({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={`logo${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      role="img"
      aria-label="Flufy"
    >
      <rect x="56" y="56" width="912" height="912" rx="200" fill="#05070d" />
      <g stroke="#8b84ff" strokeWidth="54" strokeLinecap="round">
        <line x1="314" y1="314" x2="752" y2="260" />
        <line x1="314" y1="314" x2="766" y2="748" />
        <line x1="314" y1="314" x2="340" y2="800" />
      </g>
      <g fill="#8b84ff">
        <circle cx="314" cy="314" r="168" />
        <circle cx="752" cy="260" r="76" />
        <circle cx="766" cy="748" r="76" />
        <circle cx="340" cy="800" r="76" />
      </g>
    </svg>
  )
}
