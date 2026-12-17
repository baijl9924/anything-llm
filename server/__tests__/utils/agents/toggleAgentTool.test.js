/* eslint-env jest */
process.env.STORAGE_DIR = __dirname;

jest.mock("../../../models/systemSettings", () => ({
  SystemSettings: {
    isMultiUserMode: jest.fn().mockResolvedValue(false),
    getValueOrFallback: jest.fn().mockResolvedValue("[]"),
  },
}));
jest.mock("../../../models/workspaceChats", () => ({
  WorkspaceChats: { where: jest.fn().mockResolvedValue([]) },
}));
jest.mock("../../../models/workspaceChatSummary", () => ({
  WorkspaceChatSummary: { latest: jest.fn().mockResolvedValue(null) },
}));
jest.mock("../../../models/user", () => ({
  User: { get: jest.fn().mockResolvedValue(null) },
}));
jest.mock("../../../utils/agents/aibitat/providers/ai-provider", () => ({
  systemPrompt: jest.fn().mockResolvedValue("system prompt"),
}));
jest.mock("../../../utils/agents/imported", () => ({
  activeImportedPlugins: jest.fn().mockReturnValue([]),
  validateImportedPluginHandler: jest.fn().mockReturnValue(false),
}));
jest.mock("../../../utils/agentFlows", () => ({
  AgentFlows: {
    activeFlowPlugins: jest.fn().mockReturnValue([]),
    loadFlow: jest.fn().mockReturnValue(null),
  },
}));
jest.mock("../../../utils/MCP", () =>
  jest.fn().mockImplementation(() => ({
    activeMCPServers: jest.fn().mockResolvedValue([]),
  }))
);
jest.mock("../../../utils/helpers/reasoningEffort", () => ({
  resolveReasoningEffort: jest.fn().mockResolvedValue(null),
  usesModelRouter: jest.fn().mockReturnValue(false),
}));
jest.mock("../../../utils/agents/aibitat", () => {
  const { EventEmitter } = require("events");
  return class MockAIbitat {
    constructor({ handlerProps } = {}) {
      this.handlerProps = handlerProps;
      this.emitter = new EventEmitter();
      this.agents = new Map();
      this.usedPlugins = [];
      this.removedFunctions = [];
    }
    agent(name, def) {
      this.agents.set(name, {
        ...def,
        functions: [...(def?.functions || [])],
      });
    }
    use(plugin) {
      this.usedPlugins.push(plugin.name);
      plugin.setup?.(this);
    }
    function() {}
    removeFunction(name) {
      this.removedFunctions.push(name);
    }
    onError() {}
    onMessage() {}
    onTerminate() {}
    onInterrupt() {}
    onAbort() {}
  };
});

const { SystemSettings } = require("../../../models/systemSettings");
const { AgentHandler } = require("../../../utils/agents");

async function createHandler() {
  const handler = new AgentHandler({ uuid: "test-uuid" });
  handler.log = jest.fn();
  handler.provider = "openai";
  handler.model = "gpt-4o";
  handler.invocation = {
    uuid: "test-uuid",
    workspace_id: 5,
    workspace: { id: 5, openAiTemp: 0.7 },
    user_id: 1,
    thread_id: null,
    prompt: "@agent hi",
  };
  await handler.createAIbitat({
    socket: { send: jest.fn(), close: jest.fn() },
  });
  handler.aibitat.usedPlugins = [];
  handler.aibitat.removedFunctions = [];
  return handler;
}

describe("AgentHandler mid-session toggleAgentTool", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    SystemSettings.getValueOrFallback.mockResolvedValue("[]");
  });

  it.each(["create-scheduled-job", "createScheduledJob"])(
    "blocks enabling single-user-only skill %j in multi-user mode",
    async (skill) => {
      SystemSettings.isMultiUserMode.mockResolvedValue(true);
      const handler = await createHandler();

      await handler.aibitat.toggleAgentTool({ skill, enabled: true });

      expect(handler.aibitat.usedPlugins).not.toContain("create-scheduled-job");
      expect(handler.aibitat.agents.get("@agent").functions).not.toContain(
        "create-scheduled-job"
      );
    }
  );

  it("allows enabling create-scheduled-job in single-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    const handler = await createHandler();

    await handler.aibitat.toggleAgentTool({
      skill: "create-scheduled-job",
      enabled: true,
    });

    expect(handler.aibitat.usedPlugins).toContain("create-scheduled-job");
    expect(handler.aibitat.agents.get("@agent").functions).toContain(
      "create-scheduled-job"
    );
  });

  it("still allows enabling regular skills in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    const handler = await createHandler();

    await handler.aibitat.toggleAgentTool({
      skill: "web-browsing",
      enabled: true,
    });

    expect(handler.aibitat.usedPlugins).toContain("web-browsing");
  });

  it("still allows disabling create-scheduled-job in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    const handler = await createHandler();

    await handler.aibitat.toggleAgentTool({
      skill: "create-scheduled-job",
      enabled: false,
    });

    expect(handler.aibitat.removedFunctions).toContain("create-scheduled-job");
  });

  it.each([
    "websocket",
    "chat-history",
    "chatHistory",
    "chatHistory#x",
    "model-router-cooldown",
    "modelRouterCooldown",
  ])("blocks toggling internal plugin %j on or off", async (skill) => {
    const handler = await createHandler();

    await handler.aibitat.toggleAgentTool({ skill, enabled: true });
    await handler.aibitat.toggleAgentTool({ skill, enabled: false });

    expect(handler.aibitat.usedPlugins).toEqual([]);
    expect(handler.aibitat.removedFunctions).toEqual([]);
  });

  it.each(["gmail-send-email", "gmailAgent#gmail-send-email"])(
    "blocks enabling unavailable multi-user skill %j via SKILL_FILTER_CONFIG",
    async (skill) => {
      SystemSettings.isMultiUserMode.mockResolvedValue(true);
      const handler = await createHandler();
      const before = [...handler.aibitat.agents.get("@agent").functions];

      await handler.aibitat.toggleAgentTool({ skill, enabled: true });

      expect(handler.aibitat.usedPlugins).toEqual([]);
      expect(handler.aibitat.agents.get("@agent").functions).toEqual(before);
    }
  );

  it.each(["filesystem-agent", "filesystemAgent#filesystem-read-text-file"])(
    "blocks enabling filesystem skill %j outside development or docker",
    async (skill) => {
      const prevEnv = process.env.NODE_ENV;
      const prevRuntime = process.env.ANYTHING_LLM_RUNTIME;
      process.env.NODE_ENV = "production";
      process.env.ANYTHING_LLM_RUNTIME = "cloud";
      try {
        const handler = await createHandler();
        const before = [...handler.aibitat.agents.get("@agent").functions];
        await handler.aibitat.toggleAgentTool({ skill, enabled: true });

        expect(handler.aibitat.usedPlugins).toEqual([]);
        expect(handler.aibitat.agents.get("@agent").functions).toEqual(before);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevRuntime === undefined) delete process.env.ANYTHING_LLM_RUNTIME;
        else process.env.ANYTHING_LLM_RUNTIME = prevRuntime;
      }
    }
  );

  it.each([null, "", 123, {}, ["create-scheduled-job"], "__proto__"])(
    "ignores invalid or non-string skill %p without throwing",
    async (skill) => {
      const handler = await createHandler();

      await expect(
        handler.aibitat.toggleAgentTool({ skill, enabled: true })
      ).resolves.toBeUndefined();
      expect(handler.aibitat.usedPlugins).toEqual([]);
    }
  );
});
