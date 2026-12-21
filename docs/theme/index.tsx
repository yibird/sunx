import {
  addLeadingSlash,
  addTrailingSlash,
  normalizeImagePath,
  useFrontmatter,
  useLang,
  useSite,
} from "@rspress/core/runtime";
import { Button, Link, renderHtmlOrText } from "@rspress/core/theme-original";
import clsx from "clsx";
import type { ReactNode } from "react";
import { SunxWordmark } from "./SunxWordmark";
import "@rspress/core/dist/theme/components/HomeHero/index.css";
import "@rspress/core/dist/theme/components/NavTitle/index.css";
import "./custom.css";

export * from "@rspress/core/theme-original";

/** 自定义顶部导航栏标题：将 Sunx 首字母 "S" 替换为定制日耀几何字标。 */
export function NavTitle() {
  const { site } = useSite();
  const lang = useLang();
  const themeConfig = site?.themeConfig ?? {};
  const defaultLang = site.lang ?? "";
  const locales = themeConfig?.locales;
  const localeInfo = locales?.find((locale) => locale.lang === lang);
  const title = (localeInfo?.title ?? site.title) || "Home";
  const langRoutePrefix = lang === defaultLang ? "/" : addTrailingSlash(lang);
  const { logo: rawLogo, logoText, logoHref } = site;
  const alt = logoText ? "" : title;

  const logo =
    typeof rawLogo === "string" ? (
      <img
        src={normalizeImagePath(rawLogo)}
        alt={alt}
        id="logo"
        className="rspress-logo rp-nav__title__logo-image"
      />
    ) : null;

  return (
    <div className="rp-nav__title">
      <Link href={logoHref || addLeadingSlash(langRoutePrefix)} className="rp-nav__title__link">
        {logo && <div className="rp-nav__title__logo">{logo}</div>}
        {logoText === "Sunx" ? (
          <SunxWordmark variant="nav" />
        ) : logoText ? (
          <span>{logoText}</span>
        ) : (
          !logo && <span>{title}</span>
        )}
      </Link>
    </div>
  );
}

interface HeroAction {
  link: string;
  text: string;
  theme?: "brand" | "alt";
}

interface HeroFrontmatter {
  badge?: string | { text: string; link?: string };
  name?: string;
  text?: string;
  tagline?: string;
  actions?: HeroAction[];
  image?: { src: string | { light: string; dark: string }; alt?: string };
}

/** 自定义首页 Hero：保留默认布局，仅在 name === "Sunx" 时渲染个性化字标。 */
export function HomeHero({
  beforeHeroActions,
  afterHeroActions,
  image,
}: {
  beforeHeroActions?: ReactNode;
  afterHeroActions?: ReactNode;
  image?: ReactNode;
}) {
  const { frontmatter } = useFrontmatter();
  const hero = (frontmatter?.hero ?? {}) as HeroFrontmatter;
  const hasImage = hero.image !== undefined || image !== undefined;
  const multiHeroText = hero.text
    ? hero.text
        .toString()
        .split(/\n/g)
        .filter((line) => line !== "")
    : [];
  const imageSrc =
    typeof hero.image?.src === "string"
      ? { light: hero.image.src, dark: hero.image.src }
      : (hero.image?.src ?? { light: "", dark: "" });

  return (
    <div
      className={clsx("rp-home-hero", {
        "rp-home-hero--no-image": !hasImage,
      })}
    >
      <div className="rp-home-hero__container">
        {hero.badge &&
          (typeof hero.badge === "string" ? (
            <div className="rp-home-hero__badge">{hero.badge}</div>
          ) : hero.badge.link ? (
            <Link href={hero.badge.link} className="rp-home-hero__badge">
              {hero.badge.text}
            </Link>
          ) : (
            <div className="rp-home-hero__badge">{hero.badge.text}</div>
          ))}
        <div className="rp-home-hero__content">
          <div className="rp-home-hero__title">
            {hero.name === "Sunx" ? (
              <span className="rp-home-hero__title-brand rp-home-hero__title-brand--wordmark">
                <SunxWordmark variant="hero" />
              </span>
            ) : (
              <span className="rp-home-hero__title-brand" {...renderHtmlOrText(hero.name)} />
            )}
          </div>
          {multiHeroText.map((heroText) => (
            <div
              key={heroText}
              className="rp-home-hero__subtitle"
              {...renderHtmlOrText(heroText)}
            />
          ))}
        </div>
        <p className="rp-home-hero__tagline" {...renderHtmlOrText(hero.tagline)} />
        <>
          {beforeHeroActions}
          <div className="rp-home-hero__actions">
            {hero.actions?.map((action) => (
              <Button
                key={action.link}
                type="a"
                href={action.link}
                theme={action.theme}
                className="rp-home-hero__action"
                {...renderHtmlOrText(action.text)}
              />
            ))}
          </div>
          {afterHeroActions}
        </>
      </div>
      {image ? (
        <div className="rp-home-hero__image">{image}</div>
      ) : hero.image ? (
        <div className="rp-home-hero__image">
          <img
            src={normalizeImagePath(imageSrc.light)}
            alt={hero.image?.alt}
            width={375}
            height={375}
            className="rp-home-hero__image-img rp-home-hero__image-img--light"
          />
          <img
            src={normalizeImagePath(imageSrc.dark)}
            alt={hero.image?.alt}
            width={375}
            height={375}
            className="rp-home-hero__image-img rp-home-hero__image-img--dark"
          />
        </div>
      ) : null}
    </div>
  );
}
