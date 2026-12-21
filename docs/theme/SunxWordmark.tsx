import { useId } from "react";

interface SunxWordmarkProps {
  /** 区分顶部导航栏与首页 Hero 两种排版尺寸 */
  variant: "nav" | "hero";
}

/**
 * Sunx 个性化字标：
 * - 首字母 "S" 采用前倾动感双翼切角几何造型，中轴斜切裂隙嵌入日耀太阳核；
 * - 配色与 logo.svg 严格统一：天空蓝→钴蓝 (#38BDF8 → #2563EB → #6366F1) + 琥珀日核 (#FDE047 → #FF9F0A → #F97316)。
 */
export function SunxWordmark({ variant }: SunxWordmarkProps) {
  const uid = useId().replace(/:/g, "");
  const topGradId = `sunx-s-top-${uid}`;
  const bottomGradId = `sunx-s-bottom-${uid}`;
  const coreGradId = `sunx-s-core-${uid}`;

  return (
    <span className={`sunx-wordmark sunx-wordmark--${variant}`} aria-label="Sunx">
      <svg className="sunx-wordmark__glyph" viewBox="0 0 46 50" fill="none" aria-hidden="true">
        <defs>
          <linearGradient
            id={topGradId}
            x1="8"
            y1="3"
            x2="40"
            y2="24"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#38BDF8" />
            <stop offset="58%" stopColor="#2563EB" />
            <stop offset="100%" stopColor="#4F46E5" />
          </linearGradient>
          <linearGradient
            id={bottomGradId}
            x1="39"
            y1="26"
            x2="6"
            y2="47"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#60A5FA" />
            <stop offset="52%" stopColor="#2563EB" />
            <stop offset="100%" stopColor="#6366F1" />
          </linearGradient>
          <linearGradient
            id={coreGradId}
            x1="17"
            y1="19"
            x2="29"
            y2="31"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FDE047" />
            <stop offset="55%" stopColor="#FF9F0A" />
            <stop offset="100%" stopColor="#F97316" />
          </linearGradient>
        </defs>

        {/* 上翼切角丝带：带前倾速度感，右侧以斜切收口指向太阳核 */}
        <path
          d="M39.5 6.5H20.8C13.6 6.5 8.8 10.7 8.1 17.2C7.8 20.1 8.8 22.8 10.8 24.6L16.8 19.6C16.2 18.8 15.9 17.8 16.1 16.7C16.4 14.3 18.3 13 21.1 13H34.2C36.6 13 38.7 11.4 39.5 9.1V6.5Z"
          fill={`url(#${topGradId})`}
        />

        {/* 下翼切角丝带：反向对称，左侧斜切收口，底部锋利延展 */}
        <path
          d="M6.5 43.5H25.2C32.4 43.5 37.2 39.3 37.9 32.8C38.2 29.9 37.2 27.2 35.2 25.4L29.2 30.4C29.8 31.2 30.1 32.2 29.9 33.3C29.6 35.7 27.7 37 24.9 37H11.8C9.4 37 7.3 38.6 6.5 40.9V43.5Z"
          fill={`url(#${bottomGradId})`}
        />

        {/* 中心斜切日耀核：嵌合上下双翼形成的负空间对角线 */}
        <path
          d="M15.6 22.6L26.5 18.2L30.4 27.4L19.5 31.8L15.6 22.6Z"
          fill={`url(#${coreGradId})`}
          transform="rotate(-14 23 25)"
        />
        <circle cx="23" cy="25" r="2.2" fill="#FEF9C3" fillOpacity="0.9" />
      </svg>
      <span className="sunx-wordmark__rest" aria-hidden="true">
        unx
      </span>
    </span>
  );
}
