/** Where each Task of a plan sits on the graph and the lines between them; pure, so it can be tested. */
export const NODE = { w: 176, h: 104, gx: 40, gy: 12 } as const;

export interface GraphTask {
  id: string;
  dependsOn: readonly string[];
}
export interface GraphNode {
  id: string;
  level: number;
  x: number;
  y: number;
}
/** A thin rectangle; a line is drawn as a few of these. */
export interface Segment {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface Graph {
  nodes: GraphNode[];
  edges: { from: string; to: string; segments: Segment[] }[];
  width: number;
  height: number;
}

/** A Task sits one column right of the furthest Task it waits for; Tasks of a column keep the plan's order. */
export function layoutGraph(tasks: readonly GraphTask[]): Graph {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const levels = new Map<string, number>();
  const levelOf = (id: string, path: ReadonlySet<string>): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (path.has(id)) return 0;
    const next = new Set(path).add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((dep) => byId.has(dep));
    const level = deps.reduce((deepest, dep) => Math.max(deepest, levelOf(dep, next) + 1), 0);
    levels.set(id, level);
    return level;
  };
  const rows = new Map<number, number>();
  const nodes = tasks.map((task) => {
    const level = levelOf(task.id, new Set());
    const row = rows.get(level) ?? 0;
    rows.set(level, row + 1);
    return { id: task.id, level, x: level * (NODE.w + NODE.gx), y: row * (NODE.h + NODE.gy) };
  });
  const at = new Map(nodes.map((node) => [node.id, node]));
  const edges = tasks.flatMap((task) =>
    task.dependsOn.flatMap((dep) => {
      const a = at.get(dep);
      const b = at.get(task.id);
      if (!a || !b) return [];
      const x1 = a.x + NODE.w;
      const y1 = a.y + NODE.h / 2;
      const y2 = b.y + NODE.h / 2;
      const turn = b.x - NODE.gx / 2;
      return [
        {
          from: dep,
          to: task.id,
          segments: [
            { left: x1, top: y1 - 1, width: turn - x1, height: 2 },
            { left: turn - 1, top: Math.min(y1, y2) - 1, width: 2, height: Math.abs(y1 - y2) + 2 },
            { left: turn, top: y2 - 1, width: b.x - turn, height: 2 },
          ],
        },
      ];
    }),
  );
  const columns = Math.max(0, ...nodes.map((node) => node.level + 1));
  const tallest = Math.max(0, ...rows.values());
  return {
    nodes,
    edges,
    width: columns ? columns * NODE.w + (columns - 1) * NODE.gx : 0,
    height: tallest ? tallest * NODE.h + (tallest - 1) * NODE.gy : 0,
  };
}
