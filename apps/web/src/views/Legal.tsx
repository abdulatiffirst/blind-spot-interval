import { Moon, Sun } from "lucide-react";
import { useEffect } from "react";
import { Logo } from "../public-content";
import { translate, useLanguage } from "../i18n";
import { LanguageSwitch } from "../i18n/LanguageSwitch";
import { LegalLinks, paths } from "../legal";
import { legalCopy } from "../legal-copy";
import { useTheme } from "../useTheme";

const email = "abdulatifabdunazirov@gmail.com";

export default function LegalPage({ path }: { path: keyof typeof paths }) {
  const language = useLanguage();
  const { dark, toggleTheme } = useTheme();
  const title = translate(paths[path]);
  useEffect(() => {
    document.documentElement.lang = language;
    document.title = title + " | Blind Spot Interval";
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute("content", document.title);
  }, [language, title]);
  return (
    <div className="landing legal-page">
      <header>
        <a href="/" aria-label="Blind Spot Interval">
          <Logo />
        </a>
        <div className="top-actions">
          <LanguageSwitch />
          <button
            type="button"
            className="button icon-button"
            aria-label={translate("darkTheme")}
            aria-pressed={dark}
            onClick={toggleTheme}
          >
            {dark ? <Sun size={19} /> : <Moon size={19} />}
          </button>
        </div>
      </header>
      <main>
        <h1>{title}</h1>
        {legalCopy[language][path].map(([heading, text]) => (
          <section key={heading}>
            <h2>{heading}</h2>
            <p>{text}</p>
          </section>
        ))}
        <section>
          <h2>{translate("legalContact")}</h2>
          <p>
            Abdulatif Abdunazirov · <a href={"mailto:" + email}>{email}</a>
          </p>
        </section>
      </main>
      <footer>
        <LegalLinks current={path} />
      </footer>
    </div>
  );
}
