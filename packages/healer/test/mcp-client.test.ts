import { test } from "node:test";
import assert from "node:assert/strict";
import { McpClient, flatten, parseSnapshot, type McpTransport, type McpToolResult } from "../src/mcp-client.js";

// A fake transport that returns a canned snapshot — keeps every test offline (no browser, no socket).
function fakeTransport(result: McpToolResult, capture?: { name?: string; args?: unknown }): McpTransport {
  return {
    async callTool(call) {
      if (capture) {
        capture.name = call.name;
        capture.args = call.arguments;
      }
      return result;
    },
  };
}

const SNAPSHOT = {
  structuredContent: {
    url: "http://localhost/settings",
    nodes: [
      {
        role: "document",
        children: [
          { role: "button", name: "Save", ref: "e1", children: [] },
          { role: "textbox", name: "Email", ref: "e2", testId: "email-input", children: [] },
          { role: "generic", children: [{ role: "link", name: "Help", ref: "e3", children: [] }] },
        ],
      },
    ],
  },
} satisfies McpToolResult;

test("snapshot() parses structuredContent into an AriaSnapshot", async () => {
  const client = new McpClient(fakeTransport(SNAPSHOT));
  const snap = await client.snapshot();
  assert.equal(snap.url, "http://localhost/settings");
  assert.equal(snap.nodes.length, 1);
  assert.equal(snap.nodes[0]?.role, "document");
  assert.equal(snap.nodes[0]?.children.length, 3);
});

test("snapshot() calls the default browser_snapshot tool", async () => {
  const cap: { name?: string; args?: unknown } = {};
  const client = new McpClient(fakeTransport(SNAPSHOT, cap));
  await client.snapshot({ foo: 1 });
  assert.equal(cap.name, "browser_snapshot");
  assert.deepEqual(cap.args, { foo: 1 });
});

test("snapshotTool option overrides the tool name", async () => {
  const cap: { name?: string; args?: unknown } = {};
  const client = new McpClient(fakeTransport(SNAPSHOT, cap), { snapshotTool: "aria_snapshot" });
  await client.snapshot();
  assert.equal(cap.name, "aria_snapshot");
});

test("snapshot() throws on isError result", async () => {
  const client = new McpClient(
    fakeTransport({ isError: true, content: [{ type: "text", text: "browser closed" }] }),
  );
  await assert.rejects(() => client.snapshot(), /browser_snapshot failed: browser closed/);
});

test("parseSnapshot accepts a JSON string in a text content block", () => {
  const snap = parseSnapshot({
    content: [{ type: "text", text: JSON.stringify({ url: "u", nodes: [{ role: "button", name: "X" }] }) }],
  });
  assert.equal(snap.url, "u");
  assert.equal(snap.nodes[0]?.role, "button");
  assert.equal(snap.nodes[0]?.name, "X");
  // children defaulted to [] even though the raw node omitted it.
  assert.deepEqual(snap.nodes[0]?.children, []);
});

test("parseSnapshot degrades to empty nodes on a non-JSON / unknown payload (never throws)", () => {
  const snap = parseSnapshot({ content: [{ type: "text", text: "- button \"Save\"\n- textbox" }] });
  assert.deepEqual(snap.nodes, []);
});

test("flatten walks the tree in document order", () => {
  const snap = parseSnapshot(SNAPSHOT);
  const flat = flatten(snap.nodes);
  assert.deepEqual(
    flat.map((n) => n.role),
    ["document", "button", "textbox", "generic", "link"],
  );
});

test("candidatesFor() returns every named interactive node when no target given", async () => {
  const client = new McpClient(fakeTransport(SNAPSHOT));
  const cands = await client.candidatesFor();
  assert.deepEqual(
    cands.map((n) => n.name),
    ["Save", "Email", "Help"],
  );
});

test("candidatesFor() filters by role and case-insensitive name contains", async () => {
  const client = new McpClient(fakeTransport(SNAPSHOT));
  const byRole = await client.candidatesFor({ role: "button" });
  assert.deepEqual(byRole.map((n) => n.name), ["Save"]);

  const byName = await client.candidatesFor({ name: "ema" });
  assert.deepEqual(byName.map((n) => n.name), ["Email"]);

  const both = await client.candidatesFor({ role: "link", name: "HELP" });
  assert.deepEqual(both.map((n) => n.ref), ["e3"]);
});

test("candidatesFor() carries the MCP ref for acting on the node", async () => {
  const client = new McpClient(fakeTransport(SNAPSHOT));
  const [save] = await client.candidatesFor({ role: "button" });
  assert.equal(save?.ref, "e1");
});
