"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";
import { useTranslate, type TranslationKey } from "../../features/agent-chat/i18n";
import { AgentSettingsContext, type Locale, type ThemePreference } from "../../features/agent-chat/settings/settings";
import { Button } from "../ui/button";
import styles from "./agent-settings-menu.module.css";

const THEME_OPTIONS: ReadonlyArray<readonly [ThemePreference, TranslationKey]> = [["system", "themeSystem"], ["light", "themeLight"], ["dark", "themeDark"]];
const LOCALE_OPTIONS: ReadonlyArray<readonly [Locale, string]> = [["zh-CN", "中文"], ["en-US", "English"]];

export function AgentSettingsMenu({ placement = "bottom-end", buttonClassName, iconSize = 14 }: { placement?: "bottom-end" | "right-end"; buttonClassName?: string; iconSize?: number }) {
  const { settings, update } = useContext(AgentSettingsContext);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const t = useTranslate();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  return <div ref={rootRef} className={styles.menu} onKeyDown={(event) => {
    if (event.key === "Escape" && open) {
      setOpen(false);
      rootRef.current?.querySelector<HTMLButtonElement>('[data-testid="agent-settings-open"]')?.focus();
    }
  }}>
    <Button variant="ghost" size="icon" className={buttonClassName} title={t("settings")} aria-label={t("settings")} aria-expanded={open} onClick={() => setOpen((value) => !value)} data-testid="agent-settings-open"><Settings size={iconSize} strokeWidth={1.6} /></Button>
    {open && <div className={`${styles.panel}${placement === "right-end" ? ` ${styles.panelRightEnd}` : ""}`} role="dialog" aria-label={t("settings")}>
      <fieldset>
        <legend>{t("theme")}</legend>
        {THEME_OPTIONS.map(([value, label]) => <label key={value}>
          <input type="radio" name="agent-theme" checked={settings.theme === value} onChange={() => update({ theme: value })} />{t(label)}
        </label>)}
      </fieldset>
      <fieldset>
        <legend>{t("language")}</legend>
        {LOCALE_OPTIONS.map(([value, label]) => <label key={value}>
          <input type="radio" name="agent-locale" checked={settings.locale === value} onChange={() => update({ locale: value })} />{label}
        </label>)}
      </fieldset>
    </div>}
  </div>;
}
