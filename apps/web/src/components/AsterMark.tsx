import { useId } from "react";

interface AsterMarkProps {
  size?: number;
  className?: string;
}

export function AsterMark({ size = 32, className = "" }: AsterMarkProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bgId = `zoo-bg-${uid}`;
  const glowId = `zoo-glow-${uid}`;
  const rimId = `zoo-rim-${uid}`;
  const pawId = `zoo-paw-${uid}`;
  return (
    <span
      className={`aster-mark ${className}`.trim()}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 256 256" fill="none">
        <defs>
          <linearGradient id={bgId} x1="28" y1="18" x2="224" y2="242" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFD166" />
            <stop offset="48%" stopColor="#F59E0B" />
            <stop offset="100%" stopColor="#C8580A" />
          </linearGradient>
          <radialGradient id={glowId} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(76 62) rotate(52) scale(165)">
            <stop offset="0%" stopColor="#FFF5D6" stopOpacity="0.52" />
            <stop offset="100%" stopColor="#FFF5D6" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={rimId} x1="128" y1="12" x2="128" y2="244" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFDF5" stopOpacity="0.72" />
            <stop offset="55%" stopColor="#FFFDF5" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#6B2804" stopOpacity="0.28" />
          </linearGradient>
          <linearGradient id={pawId} x1="128" y1="64" x2="128" y2="196" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFDF8" />
            <stop offset="100%" stopColor="#FCE7C4" />
          </linearGradient>
        </defs>
        <rect x="8" y="8" width="240" height="240" rx="60" fill={`url(#${bgId})`} />
        <rect x="8" y="8" width="240" height="240" rx="60" fill={`url(#${glowId})`} />
        <rect x="11" y="11" width="234" height="234" rx="57" stroke={`url(#${rimId})`} strokeWidth="6" />
        <ellipse cx="76" cy="96" rx="20.5" ry="25.5" transform="rotate(-18 76 96)" fill={`url(#${pawId})`} />
        <ellipse cx="128" cy="76" rx="22" ry="27" fill={`url(#${pawId})`} />
        <ellipse cx="180" cy="96" rx="20.5" ry="25.5" transform="rotate(18 180 96)" fill={`url(#${pawId})`} />
        <path
          d="M128 112c-30 0-54 22.5-54 47.5 0 18.5 14 31.5 32.5 31.5 8.5 0 14.5-3.2 21.5-3.2s13 3.2 21.5 3.2c18.5 0 32.5-13 32.5-31.5 0-25-24-47.5-54-47.5Z"
          fill={`url(#${pawId})`}
        />
      </svg>
    </span>
  );
}
