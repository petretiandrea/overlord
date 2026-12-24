import { NestedPages, Tabs } from "../components";
import { useTabParam } from "../tabs";
import { AgentsPage } from "./Agents";
import { RegistryPage } from "./Registry";

const TABS = [
  ["agents", "Agents"],
  ["skills", "Skills"],
  ["tools", "Tools"],
] as const;

/** Agents with the skills and tools they use, in one place. */
export function AgentsHub() {
  const [tab, setTab] = useTabParam(TABS.map(([id]) => id));
  return (
    <>
      <Tabs label="Agents" tabs={TABS} value={tab} onChange={setTab} />
      {tab === "agents" && <AgentsPage />}
      <NestedPages>
        {tab === "skills" && <RegistryPage collections={["skills"]} />}
        {tab === "tools" && <RegistryPage collections={["tools"]} />}
      </NestedPages>
    </>
  );
}
