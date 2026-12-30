import { useEffect, useState } from "react";
import { api } from "../api";
import { Notice, Panel } from "../components";

interface BuiltinTool {
  name: string;
  description: string;
  when?: string;
}

/** The tools Overlord itself serves to executions. Read-only: they are part of the controller. */
export function BuiltinTools() {
  const [tools, setTools] = useState<BuiltinTool[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    void api<{ tools: BuiltinTool[] }>("/execution-tool-catalog")
      .then((data) => setTools(data.tools))
      .catch((reason: unknown) => setError(String(reason)));
  }, []);
  return (
    <Panel title="Overlord tools">
      <p className="helper">
        Built into Overlord and given to agents during an execution. There is nothing to activate.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      {tools.map((tool) => (
        <div className="registry-row" key={tool.name}>
          <div className="registry-main">
            <code>{tool.name}</code>
            {tool.when && <span className="registry-meta">{tool.when}</span>}
          </div>
          <small className="registry-line">{tool.description}</small>
        </div>
      ))}
    </Panel>
  );
}
