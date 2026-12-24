import assert from "node:assert/strict";
import test from "node:test";
import { layoutGraph, NODE } from "../ui/src/taskGraph.js";

const at = (graph: ReturnType<typeof layoutGraph>, id: string) => {
  const node = graph.nodes.find((entry) => entry.id === id);
  assert.ok(node, id);
  return node;
};

test("a Task sits one column right of the furthest Task it waits for", () => {
  const graph = layoutGraph([
    { id: "audit", dependsOn: [] },
    { id: "runtime", dependsOn: ["audit"] },
    { id: "dev", dependsOn: ["audit"] },
    { id: "review", dependsOn: ["runtime", "dev"] },
  ]);
  assert.deepEqual(
    graph.nodes.map((node) => [node.id, node.level]),
    [
      ["audit", 0],
      ["runtime", 1],
      ["dev", 1],
      ["review", 2],
    ],
  );
  assert.equal(at(graph, "runtime").y, 0);
  assert.equal(at(graph, "dev").y, NODE.h + NODE.gy, "Tasks of one column stack in plan order");
  assert.equal(graph.width, 3 * NODE.w + 2 * NODE.gx);
  assert.equal(graph.height, 2 * NODE.h + NODE.gy);
});

test("each wait becomes a line that leaves one Task and reaches the other", () => {
  const graph = layoutGraph([
    { id: "a", dependsOn: [] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["a", "b"] },
  ]);
  assert.equal(graph.edges.length, 3);
  assert.equal(at(graph, "c").level, 2, "a long wait does not pull the Task back");
  const edge = graph.edges.find((entry) => entry.from === "a" && entry.to === "b");
  assert.ok(edge);
  const [out, , into] = edge.segments;
  assert.equal(out.left, NODE.w, "it leaves the right side of the first Task");
  assert.equal(into.left + into.width, at(graph, "b").x, "it ends at the left side of the second");
});

test("an empty plan, a missing dependency and a cycle do not break the layout", () => {
  assert.deepEqual(layoutGraph([]), { nodes: [], edges: [], width: 0, height: 0 });
  const lonely = layoutGraph([{ id: "a", dependsOn: ["ghost"] }]);
  assert.equal(lonely.edges.length, 0);
  assert.equal(at(lonely, "a").level, 0);
  const loop = layoutGraph([
    { id: "a", dependsOn: ["b"] },
    { id: "b", dependsOn: ["a"] },
  ]);
  assert.equal(loop.nodes.length, 2);
});
