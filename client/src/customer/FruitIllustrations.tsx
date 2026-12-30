import { useId } from "react";

export type FruitIllustrationId = "apple" | "banana" | "peach" | "grape" | "pineapple";

interface FruitIllustrationProps {
  fruit: FruitIllustrationId;
  className?: string;
}

/**
 * Original hand-crafted, multi-layered SVG fruit illustrations
 * (사과, 바나나, 복숭아, 포도, 파인애플) shared with the support portal.
 */
export function FruitIllustration({
  fruit,
  className = "cc-fruit-svg",
}: FruitIllustrationProps) {
  const uid = useId().replace(/:/g, "");

  if (fruit === "apple") {
    return (
      <svg viewBox="0 0 120 120" fill="none" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-apple-body`} cx="36%" cy="32%" r="72%">
            <stop offset="0%" stopColor="#ff7a6b" />
            <stop offset="38%" stopColor="#ef233c" />
            <stop offset="82%" stopColor="#b91c1c" />
            <stop offset="100%" stopColor="#7f1d1d" />
          </radialGradient>
          <linearGradient id={`${uid}-apple-leaf`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#86efac" />
            <stop offset="55%" stopColor="#22c55e" />
            <stop offset="100%" stopColor="#15803d" />
          </linearGradient>
          <radialGradient id={`${uid}-apple-glow`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.65" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
          </radialGradient>
        </defs>
        {/* Ground shadow */}
        <ellipse cx="60" cy="108" rx="30" ry="6" fill="currentColor" opacity="0.14" />
        {/* Stem */}
        <path
          d="M60 36 C59 24, 64 16, 70 12"
          stroke="#78350f"
          strokeWidth="5"
          strokeLinecap="round"
        />
        {/* Leaf */}
        <path
          d="M63 24 C73 11, 93 13, 94 26 C83 34, 70 33, 63 24 Z"
          fill={`url(#${uid}-apple-leaf)`}
        />
        <path
          d="M66 24 C75 21, 83 22, 89 25"
          stroke="#dcfce7"
          strokeWidth="1.6"
          strokeLinecap="round"
          opacity="0.7"
        />
        {/* Crisp plump apple silhouette */}
        <path
          d="M60 37 C46 27, 23 33, 21 56 C19 81, 36 104, 52 103 C56 103, 58 100, 60 100 C62 100, 64 103, 68 103 C84 104, 101 81, 99 56 C97 33, 74 27, 60 37 Z"
          fill={`url(#${uid}-apple-body)`}
        />
        {/* Top crown dimple */}
        <path
          d="M49 38 Q60 44 71 38"
          stroke="#7f1d1d"
          strokeWidth="2.4"
          strokeLinecap="round"
          opacity="0.45"
        />
        {/* Specular glossy highlight */}
        <ellipse
          cx="39"
          cy="54"
          rx="9"
          ry="16"
          transform="rotate(-18 39 54)"
          fill={`url(#${uid}-apple-glow)`}
        />
        <circle cx="35" cy="74" r="3.2" fill="#fff" opacity="0.45" />
        {/* Warm rim reflection */}
        <path
          d="M84 54 C89 65, 85 83, 74 93"
          stroke="#fca5a5"
          strokeWidth="2.5"
          strokeLinecap="round"
          opacity="0.35"
        />
      </svg>
    );
  }

  if (fruit === "peach") {
    return (
      <svg viewBox="0 0 120 120" fill="none" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-peach-left`} cx="35%" cy="30%" r="74%">
            <stop offset="0%" stopColor="#ffedd5" />
            <stop offset="32%" stopColor="#fdba74" />
            <stop offset="72%" stopColor="#fb7185" />
            <stop offset="100%" stopColor="#e11d48" />
          </radialGradient>
          <radialGradient id={`${uid}-peach-right`} cx="62%" cy="32%" r="72%">
            <stop offset="0%" stopColor="#fef3c7" />
            <stop offset="38%" stopColor="#fda4af" />
            <stop offset="80%" stopColor="#f43f5e" />
            <stop offset="100%" stopColor="#be123c" />
          </radialGradient>
          <linearGradient id={`${uid}-peach-leaf`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#86efac" />
            <stop offset="100%" stopColor="#16a34a" />
          </linearGradient>
        </defs>
        <ellipse cx="60" cy="108" rx="29" ry="6" fill="currentColor" opacity="0.14" />
        {/* Twin leaves */}
        <path
          d="M60 31 C45 14, 27 16, 26 28 C37 36, 51 36, 60 31 Z"
          fill={`url(#${uid}-peach-leaf)`}
        />
        <path
          d="M60 31 C74 12, 92 15, 94 27 C84 35, 70 36, 60 31 Z"
          fill={`url(#${uid}-peach-leaf)`}
        />
        <path
          d="M60 34 V17"
          stroke="#78350f"
          strokeWidth="4.2"
          strokeLinecap="round"
        />
        {/* Main velvety peach body */}
        <path
          d="M60 32 C38 26, 20 42, 22 66 C24 86, 44 100, 60 105 C76 100, 96 86, 98 66 C100 42, 82 26, 60 32 Z"
          fill={`url(#${uid}-peach-left)`}
        />
        {/* Right overlapping lobe for signature peach cleft */}
        <path
          d="M60 33 C76 28, 97 41, 98 65 C99 84, 79 99, 60 105 C69 89, 71 62, 60 33 Z"
          fill={`url(#${uid}-peach-right)`}
          opacity="0.92"
        />
        {/* Soft cleft highlight & crease */}
        <path
          d="M60 35 C69 55, 68 78, 60 101"
          stroke="#9f1239"
          strokeWidth="2.2"
          strokeLinecap="round"
          opacity="0.28"
        />
        <ellipse
          cx="40"
          cy="54"
          rx="10"
          ry="16"
          transform="rotate(-15 40 54)"
          fill="#fff7ed"
          opacity="0.48"
        />
        <circle cx="77" cy="52" r="5" fill="#fff" opacity="0.28" />
      </svg>
    );
  }

  if (fruit === "grape") {
    const grapes: [number, number, number][] = [
      // Back/side row for fullness
      [41, 49, 13.5],
      [79, 49, 13.5],
      [47, 70, 13],
      [73, 70, 13],
      // Main cluster front row (top -> bottom taper)
      [53, 47, 14],
      [67, 47, 14],
      [40, 62, 13],
      [60, 61, 14.5],
      [80, 62, 13],
      [49, 77, 13],
      [71, 77, 13],
      [60, 91, 13],
    ];
    return (
      <svg viewBox="0 0 120 120" fill="none" className={className} aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id={`${uid}-grape-berry`} cx="32%" cy="28%" r="72%">
            <stop offset="0%" stopColor="#d8b4fe" />
            <stop offset="32%" stopColor="#a855f7" />
            <stop offset="72%" stopColor="#7e22ce" />
            <stop offset="100%" stopColor="#4c1d95" />
          </radialGradient>
          <radialGradient id={`${uid}-grape-berry-deep`} cx="35%" cy="30%" r="75%">
            <stop offset="0%" stopColor="#c084fc" />
            <stop offset="42%" stopColor="#8b5cf6" />
            <stop offset="85%" stopColor="#5b21b6" />
            <stop offset="100%" stopColor="#3b0764" />
          </radialGradient>
          <linearGradient id={`${uid}-grape-leaf`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#86efac" />
            <stop offset="55%" stopColor="#22c55e" />
            <stop offset="100%" stopColor="#15803d" />
          </linearGradient>
        </defs>
        <ellipse cx="60" cy="109" rx="26" ry="5.5" fill="currentColor" opacity="0.14" />
        {/* Woody stem & curling vine tendril */}
        <path
          d="M60 34 C60 22, 62 15, 67 11"
          stroke="#713f12"
          strokeWidth="4.5"
          strokeLinecap="round"
        />
        <path
          d="M64 21 C74 16, 82 22, 78 29 C75 34, 69 31, 72 26"
          stroke="#22c55e"
          strokeWidth="2.8"
          strokeLinecap="round"
          fill="none"
        />
        {/* Broad grape leaf */}
        <path
          d="M59 30 C46 16, 26 17, 22 30 C27 36, 36 39, 46 36 C51 35, 56 33, 59 30 Z"
          fill={`url(#${uid}-grape-leaf)`}
        />
        <path
          d="M56 30 C46 27, 36 27, 27 29"
          stroke="#15803d"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        {/* Plump layered grape berries */}
        {grapes.map(([cx, cy, r], idx) => (
          <g key={idx}>
            <circle
              cx={cx}
              cy={cy}
              r={r}
              fill={`url(#${uid}-${idx < 4 ? "grape-berry-deep" : "grape-berry"})`}
            />
            <ellipse
              cx={cx - r * 0.34}
              cy={cy - r * 0.34}
              rx={r * 0.28}
              ry={r * 0.18}
              transform={`rotate(-30 ${cx - r * 0.34} ${cy - r * 0.34})`}
              fill="#ffffff"
              opacity={idx < 4 ? "0.28" : "0.42"}
            />
          </g>
        ))}
      </svg>
    );
  }

  if (fruit === "banana") {
    return (
      <svg viewBox="0 0 120 120" fill="none" className={className} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={`${uid}-ban-back`} x1="15%" y1="15%" x2="85%" y2="85%">
            <stop offset="0%" stopColor="#fef08a" />
            <stop offset="50%" stopColor="#eab308" />
            <stop offset="100%" stopColor="#a16207" />
          </linearGradient>
          <linearGradient id={`${uid}-ban-front`} x1="20%" y1="10%" x2="85%" y2="90%">
            <stop offset="0%" stopColor="#fef9c3" />
            <stop offset="40%" stopColor="#facc15" />
            <stop offset="85%" stopColor="#eab308" />
            <stop offset="100%" stopColor="#ca8a04" />
          </linearGradient>
        </defs>
        <ellipse cx="62" cy="107" rx="34" ry="5.5" fill="currentColor" opacity="0.14" />
        {/* Stem crown */}
        <path d="M78 18 L86 26 L77 35 L71 27 Z" fill="#713f12" />
        {/* Back banana */}
        <path
          d="M74 28 C78 52, 66 76, 36 86 C27 89, 21 86, 21 81 C37 73, 56 58, 63 32 Z"
          fill={`url(#${uid}-ban-back)`}
        />
        {/* Front lively banana */}
        <path
          d="M80 28 C93 52, 85 83, 52 97 C36 103, 21 100, 17 92 C16 89, 19 86, 25 86 C48 86, 70 68, 72 34 Z"
          fill={`url(#${uid}-ban-front)`}
        />
        {/* Crisp ridge highlight */}
        <path
          d="M77 42 C76 66, 58 86, 31 92"
          stroke="#fefce8"
          strokeWidth="4"
          strokeLinecap="round"
          opacity="0.72"
        />
        {/* Subtle shading crease */}
        <path
          d="M82 48 C83 71, 66 90, 42 97"
          stroke="#a16207"
          strokeWidth="2"
          strokeLinecap="round"
          opacity="0.35"
        />
        {/* Dark banana tips */}
        <circle cx="19" cy="91" r="3" fill="#713f12" />
        <circle cx="22" cy="82" r="2.4" fill="#713f12" />
      </svg>
    );
  }

  // pineapple
  return (
    <svg viewBox="0 0 120 120" fill="none" className={className} aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={`${uid}-pine-body`} cx="38%" cy="35%" r="72%">
          <stop offset="0%" stopColor="#fde047" />
          <stop offset="48%" stopColor="#f59e0b" />
          <stop offset="100%" stopColor="#b45309" />
        </radialGradient>
        <linearGradient id={`${uid}-pine-crown`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#4ade80" />
          <stop offset="55%" stopColor="#16a34a" />
          <stop offset="100%" stopColor="#14532d" />
        </linearGradient>
      </defs>
      <ellipse cx="60" cy="110" rx="26" ry="5.5" fill="currentColor" opacity="0.14" />
      {/* Layered lively spiky crown */}
      <path d="M60 44 C54 27, 41 18, 30 22 C39 29, 45 37, 49 46 Z" fill="#15803d" />
      <path d="M60 44 C66 27, 79 18, 90 22 C81 29, 75 37, 71 46 Z" fill="#15803d" />
      <path
        d="M60 44 C50 28, 49 14, 60 8 C71 14, 70 28, 60 44 Z"
        fill={`url(#${uid}-pine-crown)`}
      />
      <path d="M55 46 C46 33, 39 30, 35 36 C42 40, 47 44, 52 49 Z" fill="#22c55e" />
      <path d="M65 46 C74 33, 81 30, 85 36 C78 40, 73 44, 68 49 Z" fill="#22c55e" />
      {/* Golden pineapple oval */}
      <rect
        x="32"
        y="43"
        width="56"
        height="64"
        rx="27"
        fill={`url(#${uid}-pine-body)`}
      />
      {/* Crisp diamond cross-hatching */}
      <g stroke="#92400e" strokeWidth="1.6" strokeLinecap="round" opacity="0.45">
        <path d="M40 53 L78 91" />
        <path d="M51 46 L85 80" />
        <path d="M35 66 L69 100" />
        <path d="M80 53 L42 91" />
        <path d="M69 46 L35 80" />
        <path d="M85 66 L51 100" />
      </g>
      {/* Honey highlight dots inside diamonds */}
      <g fill="#fef9c3" opacity="0.65">
        <circle cx="52" cy="64" r="2" />
        <circle cx="67" cy="64" r="2" />
        <circle cx="60" cy="74" r="2" />
        <circle cx="48" cy="79" r="1.8" />
        <circle cx="72" cy="79" r="1.8" />
      </g>
      {/* Specular highlight */}
      <ellipse
        cx="46"
        cy="63"
        rx="6"
        ry="15"
        transform="rotate(-10 46 63)"
        fill="#ffffff"
        opacity="0.28"
      />
    </svg>
  );
}
