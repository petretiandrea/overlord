import { NestedPages, PageHeader, Tabs } from "../components";
import { useTabParam } from "../tabs";
import { OrchestrationPage } from "./Orchestration";
import { AutomationPage } from "./Automation";
import { WorkspacesPage } from "./Workspaces";
import { ProjectsPage } from "./Projects";
import { UsagePage } from "./Usage";
import { NotesPage } from "./Notes";
import { LimitsSettings, SecuritySettings, SettingsHistory } from "./ControllerSettings";

const TABS = [
  ["environments", "Environments"],
  ["triggers", "Triggers"],
  ["repositories", "Repositories"],
  ["usage", "Usage and limits"],
  ["notes", "Notes"],
  ["security", "Security"],
  ["limits", "Limits and backends"],
  ["history", "History"],
] as const;

/** Where Works run, what starts them, which repositories they use, what they may spend and what agents remember. */
export function SettingsPage() {
  const [tab, setTab] = useTabParam(TABS.map(([id]) => id));
  return (
    <>
      <PageHeader
        title="Settings"
        description="Where Works run, what starts them on their own, which repositories they use, how much they may spend and what agents remember."
      />
      <Tabs label="Settings" tabs={TABS} value={tab} onChange={setTab} />
      <NestedPages>
        {tab === "environments" && <OrchestrationPage view="environments" />}
        {tab === "triggers" && (
          <>
            <OrchestrationPage view="rules" />
            <AutomationPage />
          </>
        )}
        {tab === "repositories" && (
          <>
            <WorkspacesPage />
            <ProjectsPage />
          </>
        )}
        {tab === "usage" && <UsagePage />}
        {tab === "notes" && <NotesPage />}
        {tab === "security" && <SecuritySettings />}
        {tab === "limits" && <LimitsSettings />}
        {tab === "history" && <SettingsHistory />}
      </NestedPages>
    </>
  );
}
