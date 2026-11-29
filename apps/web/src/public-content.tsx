import { materialParts } from "./material-links";
import { lazy, Suspense } from "react";
import { translate } from "./i18n";
const ShareLink = lazy(() =>
  import("./DeviceActions").then(({ ShareLink }) => ({ default: ShareLink })),
);
export function Logo() {
  return (
    <div className="logo">
      <img
        className="brand-mark"
        src="/favicon.svg"
        width="38"
        height="38"
        alt=""
      />
      <span>
        blind spot<small>INTERVAL</small>
      </span>
    </div>
  );
}
export function Materials({
  items = [],
  shareLinks = false,
}: {
  items?: { text: string }[];
  shareLinks?: boolean;
}) {
  if (!items.length) return null;
  return (
    <ul className="materials">
      {items.map((m, i) => (
        <li
          key={i}
          className={
            /^\s*[-*•‣◦]\s/u.test(m.text) ? "material-with-bullet" : undefined
          }
        >
          {materialParts(m.text).map((part, j) =>
            typeof part === "string" ? (
              part
            ) : (
              <span key={j}>
                <a href={part.href} target="_blank" rel="noopener noreferrer">
                  {part.text}
                </a>
                {shareLinks && (
                  <Suspense fallback={null}>
                    <ShareLink
                      url={part.href}
                      label={translate("shareResourceLink")}
                      compact
                    />
                  </Suspense>
                )}
              </span>
            ),
          )}
        </li>
      ))}
    </ul>
  );
}
