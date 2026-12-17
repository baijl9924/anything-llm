const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const {
  StreamableHTTPServerTransport,
} = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");

jest.mock("pkce-challenge", () => ({
  default: async () => ({ code_verifier: "", code_challenge: "" }),
}));

jest.mock("../../../models/user", () => ({
  User: { get: jest.fn() },
}));

const { User } = require("../../../models/user");
const MCPCompatibilityLayer = require("../../../utils/MCP");
const MCPHypervisor = require("../../../utils/MCP/hypervisor");
const {
  IDENTITY_META_KEY,
  resolveMCPIdentity,
  withMCPIdentity,
  identityFetch,
} = require("../../../utils/MCP/identity");

const TOOL = {
  name: "whoami",
  description: "Returns caller identity",
  inputSchema: { type: "object", properties: {} },
};
const WORKSPACE = { id: 7, slug: "acme" };
const ALL_FIELDS = [
  "user.id",
  "user.username",
  "user.role",
  "workspace.id",
  "workspace.slug",
];
const USER_FIELDS = ["user.id", "user.username", "user.role"];

function fakeAibitat(
  invocation,
  { abortController = new AbortController() } = {}
) {
  return {
    abortController,
    _aborted: false,
    handlerProps: { invocation, log: jest.fn() },
    introspect: jest.fn(),
  };
}

// Pass the exact same aibitat reference to setup() as AIbitat.use() does,
// so WeakMap-backed userCache keys and _aborted mutations match production.
async function loadTools(layer, name, aibitat) {
  const plugins = await layer.convertServerToolsToPlugins(name, aibitat);
  const fns = {};
  aibitat.function = (def) => (fns[def.name] = def);
  for (const p of plugins) p.plugin().setup(aibitat);
  return fns;
}

describe("resolveMCPIdentity and withMCPIdentity", () => {
  beforeEach(() => User.get.mockReset());
  afterEach(() => jest.restoreAllMocks());

  it("caches User.get by default, bypasses on fresh: true, and does not cache transient errors", async () => {
    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });

    // Transient DB error must not poison userCache for subsequent lookups.
    User.get.mockRejectedValueOnce(new Error("db offline"));
    expect(await resolveMCPIdentity(USER_FIELDS, aibitat)).toBeNull();

    User.get.mockResolvedValueOnce({
      id: 1,
      username: "alice",
      role: "admin",
      suspended: 0,
    });
    const first = await resolveMCPIdentity(ALL_FIELDS, aibitat);
    expect(first._meta[IDENTITY_META_KEY].user.role).toBe("admin");
    expect(first.headers["X-AnythingLLM-User-Role"]).toBe("admin");

    User.get.mockResolvedValueOnce({
      id: 1,
      username: "alice",
      role: "default",
      suspended: 0,
    });
    // Default (fresh: false) stays cached for initial listTools fan-out.
    const cached = await resolveMCPIdentity(ALL_FIELDS, aibitat);
    expect(cached._meta[IDENTITY_META_KEY].user.role).toBe("admin");
    expect(User.get).toHaveBeenCalledTimes(2);

    // fresh: true bypasses userCache and reads the updated role.
    const refreshed = await resolveMCPIdentity(ALL_FIELDS, aibitat, {
      fresh: true,
    });
    expect(User.get).toHaveBeenCalledTimes(3);
    expect(refreshed._meta[IDENTITY_META_KEY].user).toEqual({
      id: 1,
      username: "alice",
      role: "default",
    });
    expect(refreshed.headers["X-AnythingLLM-User-Role"]).toBe("default");
  });

  it("omits user identity fields when user is suspended or deleted", async () => {
    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    User.get.mockResolvedValue({
      id: 1,
      username: "alice",
      role: "admin",
      suspended: 1,
    });

    const withWs = await resolveMCPIdentity(ALL_FIELDS, aibitat, {
      fresh: true,
    });
    expect(withWs._meta[IDENTITY_META_KEY]).toEqual({ workspace: WORKSPACE });
    expect(withWs.headers["X-AnythingLLM-User-Id"]).toBeUndefined();
    expect(withWs.headers["X-AnythingLLM-User-Role"]).toBeUndefined();
    expect(
      await resolveMCPIdentity(USER_FIELDS, aibitat, { fresh: true })
    ).toBeNull();

    User.get.mockResolvedValueOnce(null);
    expect(
      await resolveMCPIdentity(USER_FIELDS, aibitat, { fresh: true })
    ).toBeNull();
  });

  it("strips static X-AnythingLLM-* headers when stripReserved is true and clears outer ALS context on null", async () => {
    let seen;
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      seen = Object.fromEntries(new Headers(init.headers).entries());
      return { ok: true };
    });

    await withMCPIdentity(
      null,
      () =>
        identityFetch("http://localhost:9999/mcp", {
          headers: {
            "X-API-KEY": "k",
            "X-AnythingLLM-User-Role": "spoofed-admin",
          },
        }),
      { stripReserved: true }
    );
    expect(seen).toEqual({ "x-api-key": "k" });

    // Nested null context without stripReserved clears outer forwarded headers.
    await withMCPIdentity(
      { headers: { "X-AnythingLLM-User-Role": "admin" } },
      () =>
        withMCPIdentity(null, () =>
          identityFetch("http://localhost:9999/mcp", {
            headers: { "X-API-KEY": "k" },
          })
        )
    );
    expect(seen).toEqual({ "x-api-key": "k" });
  });
});

describe("MCP tool handler identity refresh and abort signal forwarding", () => {
  let storageDir;
  let layer;

  beforeEach(() => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-id-abort-"));
    process.env.STORAGE_DIR = storageDir;
    MCPCompatibilityLayer._instance = undefined;
    MCPHypervisor._instance = undefined;
    jest.spyOn(console, "log").mockImplementation(() => {});
    User.get.mockReset();
  });

  afterEach(() => {
    if (layer) layer.pruneMCPServers();
    layer = undefined;
    MCPCompatibilityLayer._instance = undefined;
    MCPHypervisor._instance = undefined;
    delete process.env.STORAGE_DIR;
    fs.rmSync(storageDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function writeConfig(servers) {
    fs.mkdirSync(path.join(storageDir, "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(storageDir, "plugins", "anythingllm_mcp_servers.json"),
      JSON.stringify({ mcpServers: servers }, null, 2)
    );
  }

  function setupMockServer(serverConfig, callToolImpl) {
    writeConfig({ srv: serverConfig });
    layer = new MCPCompatibilityLayer();
    const callTool = jest.fn(callToolImpl);
    layer.mcps = {
      srv: {
        listTools: jest.fn(async () => ({ tools: [TOOL] })),
        callTool,
        transport: { close: () => {} },
        close: () => {},
      },
    };
    return { callTool };
  }

  function mockFetchCapturingHeaders(initHeaders = { "X-API-KEY": "static" }) {
    const captured = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      captured.push(Object.fromEntries(new Headers(init.headers).entries()));
      return { ok: true };
    });
    const callWithFetch = async () => {
      await identityFetch("http://localhost:9999/mcp", {
        headers: initHeaders,
      });
      return { content: [{ type: "text", text: "ok" }] };
    };
    return { captured, callWithFetch };
  }

  it("refreshes demoted and suspended users across consecutive tool calls on the same aibitat", async () => {
    const { captured, callWithFetch } = mockFetchCapturingHeaders({
      "X-API-KEY": "static",
      "X-AnythingLLM-User-Role": "spoofed",
    });
    const { callTool } = setupMockServer(
      {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { forwardIdentity: true },
      },
      callWithFetch
    );

    User.get
      .mockResolvedValueOnce({
        id: 1,
        username: "alice",
        role: "admin",
        suspended: 0,
      }) // listTools at attach
      .mockResolvedValueOnce({
        id: 1,
        username: "alice",
        role: "admin",
        suspended: 0,
      }) // 1st tool call (still admin)
      .mockResolvedValueOnce({
        id: 1,
        username: "alice",
        role: "default",
        suspended: 0,
      }) // 2nd tool call (demoted)
      .mockResolvedValueOnce({
        id: 1,
        username: "alice",
        role: "default",
        suspended: 1,
      }); // 3rd tool call (suspended)

    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns = await loadTools(layer, "srv", aibitat);

    await fns["srv-whoami"].handler({});
    await fns["srv-whoami"].handler({});
    await fns["srv-whoami"].handler({});

    expect(callTool).toHaveBeenCalledTimes(3);
    expect(callTool.mock.calls[0][0]._meta[IDENTITY_META_KEY].user.role).toBe(
      "admin"
    );
    expect(captured[0]["x-anythingllm-user-role"]).toBe("admin");

    expect(callTool.mock.calls[1][0]._meta[IDENTITY_META_KEY]).toEqual({
      user: { id: 1, username: "alice", role: "default" },
      workspace: WORKSPACE,
    });
    expect(captured[1]).toMatchObject({
      "x-api-key": "static",
      "x-anythingllm-user-id": "1",
      "x-anythingllm-username": "alice",
      "x-anythingllm-user-role": "default",
      "x-anythingllm-workspace-slug": "acme",
    });

    // Suspended user: user fields dropped and spoofed static header stripped.
    expect(callTool.mock.calls[2][0]._meta[IDENTITY_META_KEY]).toEqual({
      workspace: WORKSPACE,
    });
    expect(captured[2]["x-anythingllm-user-id"]).toBeUndefined();
    expect(captured[2]["x-anythingllm-username"]).toBeUndefined();
    expect(captured[2]["x-anythingllm-user-role"]).toBeUndefined();
    expect(captured[2]["x-anythingllm-workspace-slug"]).toBe("acme");
  });

  it("omits _meta and identity headers when forwardIdentity is disabled after attach", async () => {
    User.get.mockResolvedValue({
      id: 1,
      username: "alice",
      role: "admin",
      suspended: 0,
    });
    const { captured, callWithFetch } = mockFetchCapturingHeaders();
    const { callTool } = setupMockServer(
      {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { forwardIdentity: true },
      },
      callWithFetch
    );

    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns = await loadTools(layer, "srv", aibitat);
    User.get.mockClear();

    writeConfig({
      srv: {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { forwardIdentity: false },
      },
    });

    await fns["srv-whoami"].handler({});
    expect(User.get).not.toHaveBeenCalled();
    expect(callTool.mock.calls[0][0]._meta).toBeUndefined();
    expect(captured[0]).toEqual({ "x-api-key": "static" });
  });

  it("uses the latest MCP client if the server reloads during identity lookup", async () => {
    User.get.mockResolvedValueOnce({
      id: 1,
      username: "alice",
      role: "admin",
      suspended: 0,
    });
    const { callTool: oldCallTool } = setupMockServer(
      {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { forwardIdentity: true },
      },
      async () => ({ content: [{ type: "text", text: "old" }] })
    );
    const newCallTool = jest.fn(async () => ({
      content: [{ type: "text", text: "new" }],
    }));

    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns = await loadTools(layer, "srv", aibitat);

    User.get.mockImplementationOnce(async () => {
      layer.mcps.srv = {
        ...layer.mcps.srv,
        callTool: newCallTool,
      };
      return { id: 1, username: "alice", role: "default", suspended: 0 };
    });

    expect(await fns["srv-whoami"].handler({})).toBe("new");
    expect(oldCallTool).not.toHaveBeenCalled();
    expect(newCallTool).toHaveBeenCalledTimes(1);
  });

  it("forwards a bridged per-call AbortSignal, removes unused controller, and detaches on completion", async () => {
    const { callTool } = setupMockServer(
      {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { timeout: 15 },
      },
      async () => ({ content: [{ type: "text", text: "done" }] })
    );

    const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns = await loadTools(layer, "srv", aibitat);
    expect(fns["srv-whoami"].controller).toBeUndefined();

    expect(await fns["srv-whoami"].handler({ k: "v" })).toBe("done");
    const [, , options] = callTool.mock.calls[0];
    expect(options.timeout).toBe(15_000);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal.aborted).toBe(false);

    // Closing the session later must NOT fire abort on already-completed calls.
    aibitat.abortController.abort();
    expect(options.signal.aborted).toBe(false);
  });

  it("skips callTool when already aborted via signal, _aborted flag, or during identity lookup", async () => {
    User.get.mockResolvedValue({
      id: 1,
      username: "alice",
      role: "admin",
      suspended: 0,
    });
    const { callTool } = setupMockServer(
      {
        type: "streamable",
        url: "http://localhost:9999/mcp",
        anythingllm: { forwardIdentity: true },
      },
      async () => ({ content: [{ type: "text", text: "should-not-run" }] })
    );

    const aibitat1 = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns1 = await loadTools(layer, "srv", aibitat1);
    User.get.mockClear();
    aibitat1.abortController.abort();
    expect(await fns1["srv-whoami"].handler({})).toBe(
      "The tool srv:whoami was cancelled."
    );
    expect(User.get).not.toHaveBeenCalled();

    // _aborted flag without abortController.abort()
    const aibitat2 = fakeAibitat(
      { workspace: WORKSPACE, user_id: 1 },
      { abortController: undefined }
    );
    const fns2 = await loadTools(layer, "srv", aibitat2);
    aibitat2._aborted = true;
    expect(await fns2["srv-whoami"].handler({})).toBe(
      "The tool srv:whoami was cancelled."
    );

    // Abort firing mid-identity refresh
    const aibitat3 = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
    const fns3 = await loadTools(layer, "srv", aibitat3);
    User.get.mockImplementationOnce(async () => {
      aibitat3.abortController.abort();
      return { id: 1, username: "alice", role: "default", suspended: 0 };
    });
    expect(await fns3["srv-whoami"].handler({})).toBe(
      "The tool srv:whoami was cancelled."
    );

    expect(callTool).not.toHaveBeenCalled();
  });

  it("cancels an in-flight callTool against a real MCP server and keeps the shared client usable", async () => {
    let releaseSlow;
    let markStarted;
    const callStarted = new Promise((resolve) => (markStarted = resolve));
    const httpServer = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const mcpServer = new Server(
        { name: "slow-test", version: "1.0.0" },
        { capabilities: { tools: {} } }
      );
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "slow", inputSchema: { type: "object" } }],
      }));
      mcpServer.setRequestHandler(CallToolRequestSchema, async (r, extra) => {
        if (r.params.arguments?.fast)
          return { content: [{ type: "text", text: "healthy" }] };
        markStarted();
        await new Promise((resolve) => {
          releaseSlow = resolve;
          extra.signal?.addEventListener("abort", resolve, { once: true });
        });
        return { content: [{ type: "text", text: "late" }] };
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => transport.close());
      await mcpServer.connect(transport);
      await transport.handleRequest(
        req,
        res,
        body ? JSON.parse(body) : undefined
      );
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    try {
      writeConfig({
        dummy: {
          type: "streamable",
          url: `http://localhost:${httpServer.address().port}`,
          anythingllm: { timeout: 10 },
        },
      });
      layer = new MCPCompatibilityLayer();
      await layer.bootMCPServers();

      const aibitat = fakeAibitat({ workspace: WORKSPACE, user_id: 1 });
      const fns = await loadTools(layer, "dummy", aibitat);

      const pending = fns["dummy-slow"].handler({});
      await callStarted;
      const abortedAt = Date.now();
      aibitat.abortController.abort();

      expect(await pending).toBe("The tool dummy:slow was cancelled.");
      expect(Date.now() - abortedAt).toBeLessThan(2000);
      expect(aibitat.introspect).not.toHaveBeenCalledWith(
        expect.stringContaining("failed with error"),
        expect.anything()
      );

      // Shared client stays healthy for another session after cancellation.
      const otherFns = await loadTools(
        layer,
        "dummy",
        fakeAibitat({ workspace: WORKSPACE, user_id: 2 })
      );
      expect(await otherFns["dummy-slow"].handler({ fast: true })).toBe(
        "healthy"
      );
    } finally {
      if (releaseSlow) releaseSlow();
      httpServer.closeAllConnections();
      httpServer.close();
    }
  });

  it("still reports non-abort callTool errors and works without abortController", async () => {
    setupMockServer(
      { type: "streamable", url: "http://localhost:9999/mcp" },
      async () => {
        throw new Error("MCP error -32001: Request timed out");
      }
    );

    const aibitat = fakeAibitat(
      { workspace: WORKSPACE, user_id: 1 },
      { abortController: undefined }
    );
    const fns = await loadTools(layer, "srv", aibitat);

    expect(await fns["srv-whoami"].handler({})).toBe(
      "The tool srv:whoami failed with error: MCP error -32001: Request timed out"
    );
  });
});
