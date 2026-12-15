import { defineConfig } from "@rspress/core";

const docsBase =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.DOCS_BASE || "/";

export default defineConfig({
  root: "docs",
  base: docsBase,
  title: "Sunx",
  description: "基于 Bun + TypeScript 的模块化高性能后端基础设施框架",
  icon: "/logo.svg",
  logo: "/logo.svg",
  logoText: "Sunx",
  lang: "zh",
  locales: [
    {
      lang: "zh",
      label: "简体中文",
      title: "Sunx",
      description: "基于 Bun + TypeScript 的模块化高性能后端基础设施框架",
    },
    {
      lang: "en",
      label: "English",
      title: "Sunx",
      description:
        "Modular, zero-reflection backend infrastructure framework built for Bun & TypeScript",
    },
  ],
  themeConfig: {
    lastUpdated: true,
    enableScrollToTop: true,
    footer: {
      message: "Sunx — Modular Backend Infrastructure at Bun Speed.",
    },
    socialLinks: [
      {
        icon: "github",
        mode: "link",
        content: "https://github.com/yibird/sunx",
      },
    ],
  },
  markdown: {
    showLineNumbers: true,
    defaultWrapCode: false,
  },
});
