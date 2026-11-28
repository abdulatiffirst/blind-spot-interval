import type { ReactNode } from "react";
import { translate, useLanguage } from "./i18n";

export const paths = {
  "/privacy": "privacyPolicy",
  "/terms": "termsOfService",
  "/support": "supportCenter",
} as const;

export const legalPath = (pathname: string) => {
  const path = pathname.replace(/\/$/, "");
  return Object.hasOwn(paths, path) ? (path as keyof typeof paths) : null;
};

export function LegalLinks({
  current,
  children,
}: {
  current?: keyof typeof paths;
  children?: ReactNode;
}) {
  useLanguage();
  return (
    <nav className="legal-links" aria-label={translate("legalNavigation")}>
      {Object.entries(paths).map(([path, label]) => (
        <a
          key={path}
          href={path}
          aria-current={path === current ? "page" : undefined}
        >
          {translate(label)}
        </a>
      ))}
      {children}
    </nav>
  );
}
