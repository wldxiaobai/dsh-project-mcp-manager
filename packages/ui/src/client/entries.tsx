/** Entry shells: the sidebar row glyph, the page it opens, and the settings section. */
import { Button, IconChevronLeftOutlineMedium, IconDatabaseOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives/client";
import { McpPanel } from "./McpPanel.tsx";
import type { McpUiLocaleKey } from "./locales.ts";

/** DSH 0.4 全局 Slot 的 useSessions 视图。recentViews 只保留历史，不表示当前选中。 */
interface SessionList {
  readonly byId: Readonly<Record<string, { id: string; retainedBy: { mainView?: number } }>>;
}

function selectMainSession({ byId }: SessionList): string | undefined {
  return Object.values(byId).find((row) => (row.retainedBy.mainView ?? 0) > 0)?.id;
}

export interface McpEntryProps {
  readonly t: (key: McpUiLocaleKey, params?: Record<string, unknown>) => string;
  readonly useSessions: <T>(selector: (sessions: SessionList) => T) => T;
}

/** The sidebar page also receives the navigation command; the settings section does not. */
export interface McpSidebarPageProps extends McpEntryProps {
  /** Select the conversation surface without changing the current session. */
  readonly onBack?: () => void;
}

/** The sidebar row's glyph; the shell asks for the square edge and reads the active state itself. */
export function McpPanelIcon({ size }: Readonly<{ size?: number }>) {
  return <IconDatabaseOutlineRegular size={size ?? 16} />;
}

/** The sidebar page: page chrome around the shared panel, with no logic of its own. */
export function McpSidebarPage({ t, onBack, useSessions }: McpSidebarPageProps) {
  const sessionId = useSessions(selectMainSession);
  return (
    <div className="dsh-mcp-page">
      <div className="dsh-mcp-page-inner">
        <div className="dsh-mcp-page-head">
          <h1 className="dsh-mcp-page-title">{t("panelLabel")}</h1>
          {onBack !== undefined && (
            <Button variant="outline" size="md" type="button" icon={<IconChevronLeftOutlineMedium size={16} />} onClick={onBack}>
              {t("backToWorkspace")}
            </Button>
          )}
        </div>
        <McpPanel t={t} sessionId={sessionId} />
      </div>
    </div>
  );
}

/** The settings sidebar entry: the settings shell already owns the title, close, and padding. */
export function McpSettingsSection({ t, useSessions }: McpEntryProps) {
  const sessionId = useSessions(selectMainSession);
  return <McpPanel t={t} sessionId={sessionId} />;
}
