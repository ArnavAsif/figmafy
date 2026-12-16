export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect width="28" height="28" rx="7" fill="#48294E" />
      <rect
        x="6.5"
        y="6.5"
        width="15"
        height="15"
        rx="2.5"
        stroke="white"
        strokeWidth="2"
      />
      <rect x="11" y="11" width="6" height="6" rx="1.2" fill="white" />
      <circle cx="21" cy="21" r="2.2" fill="#FF896F" />
    </svg>
  );
}
