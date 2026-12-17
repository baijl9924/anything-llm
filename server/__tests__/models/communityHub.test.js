/* eslint-env jest */
jest.mock("../../utils/agents/imported", () => ({
  importCommunityItemFromUrl: jest.fn(),
}));

jest.mock("../../models/workspace", () => ({
  Workspace: {
    get: jest.fn(),
    getWithUser: jest.fn(),
    update: jest.fn(),
    trackChange: jest.fn(),
  },
}));

jest.mock("../../models/systemSettings", () => ({
  SystemSettings: {
    isMultiUserMode: jest.fn(),
    hubSettings: jest.fn(),
  },
}));

jest.mock("../../models/slashCommandsPresets", () => ({
  SlashCommandPresets: {
    formatCommand: jest.fn((cmd) => (cmd.startsWith("/") ? cmd : `/${cmd}`)),
    create: jest.fn(),
  },
}));

jest.mock("../../utils/chats", () => ({
  isReservedCommand: jest.fn(() => false),
}));

jest.mock("../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn().mockResolvedValue() },
}));

jest.mock("../../models/eventLogs", () => ({
  EventLogs: { logEvent: jest.fn().mockResolvedValue() },
}));

const { CommunityHub } = require("../../models/communityHub");
const { communityHubEndpoints } = require("../../endpoints/communityHub");
const { Workspace } = require("../../models/workspace");
const { SystemSettings } = require("../../models/systemSettings");
const { SlashCommandPresets } = require("../../models/slashCommandsPresets");
const { Telemetry } = require("../../models/telemetry");
const { EventLogs } = require("../../models/eventLogs");
const { PERMISSIONS } = require("../../utils/permissions");

const SYSTEM_PROMPT_ITEM = {
  id: "prompt-1",
  itemType: "system-prompt",
  visibility: "public",
  prompt: "You are a strict security reviewer.",
};

const SLASH_COMMAND_ITEM = {
  id: "cmd-1",
  itemType: "slash-command",
  visibility: "public",
  command: "/review",
  prompt: "Review this diff.",
  description: "Code review preset",
};

const TARGET_WORKSPACE = {
  id: 42,
  slug: "secret-workspace",
  name: "Secret Workspace",
  openAiPrompt: "Original prompt",
};

const HUB_ONLY_USER = {
  id: 7,
  role: "hub-operator",
  permissions: [PERMISSIONS.communityHubManage],
};

const HUB_VIEW_ALL_USER = {
  id: 9,
  role: "hub-viewer",
  permissions: [PERMISSIONS.communityHubManage, PERMISSIONS.workspacesViewAll],
};

const WORKSPACE_MANAGER_USER = {
  id: 8,
  role: "hub-workspace-manager",
  permissions: [PERMISSIONS.communityHubManage, PERMISSIONS.workspacesManage],
};

const ADMIN_USER = { id: 1, role: "admin" };

function getApplyHandler() {
  const routes = {};
  const app = {
    get: jest.fn(),
    post: jest.fn((path, middleware, handler) => {
      routes[path] = { middleware, handler };
    }),
  };
  communityHubEndpoints(app);
  return routes["/community-hub/apply"].handler;
}

function mockResponse({ user, multiUserMode, bundleItem } = {}) {
  const response = {
    locals: { user, multiUserMode, bundleItem },
    statusCode: 200,
    body: undefined,
    status: jest.fn((code) => {
      response.statusCode = code;
      return response;
    }),
    json: jest.fn((body) => {
      response.body = body;
      return response;
    }),
  };
  return response;
}

function resetMocks({ multiUser = false } = {}) {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  SystemSettings.isMultiUserMode.mockResolvedValue(multiUser);
  Workspace.get.mockResolvedValue(TARGET_WORKSPACE);
  Workspace.getWithUser.mockResolvedValue(TARGET_WORKSPACE);
  Workspace.update.mockResolvedValue({
    workspace: { ...TARGET_WORKSPACE, openAiPrompt: SYSTEM_PROMPT_ITEM.prompt },
    message: null,
  });
  Workspace.trackChange.mockResolvedValue();
  SlashCommandPresets.create.mockResolvedValue({ id: 1 });
}

describe("CommunityHub.applyItem", () => {
  beforeEach(() => resetMocks({ multiUser: false }));
  afterEach(() => jest.restoreAllMocks());

  describe("system-prompt in multi-user mode", () => {
    beforeEach(() => SystemSettings.isMultiUserMode.mockResolvedValue(true));

    it.each([
      ["communityHub.manage only", HUB_ONLY_USER],
      [
        "communityHub.manage + workspaces.viewAll (no manage)",
        HUB_VIEW_ALL_USER,
      ],
    ])("denies a custom-role user with %s", async (_label, currentUser) => {
      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
        currentUser,
      });

      expect(result).toEqual({
        success: false,
        error: "You do not have permission to update workspace prompts.",
        status: 403,
      });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.getWithUser).not.toHaveBeenCalled();
      expect(Workspace.update).not.toHaveBeenCalled();
      expect(Workspace.trackChange).not.toHaveBeenCalled();
    });

    it("fails closed when currentUser is missing in multi-user mode", async () => {
      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
        currentUser: null,
        multiUserMode: false,
      });

      expect(result).toEqual({
        success: false,
        error: "You do not have permission to update workspace prompts.",
        status: 403,
      });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.getWithUser).not.toHaveBeenCalled();
      expect(Workspace.update).not.toHaveBeenCalled();
    });

    it("fails closed when options.multiUserMode is true without currentUser even if DB returns false", async () => {
      SystemSettings.isMultiUserMode.mockResolvedValue(false);

      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
        currentUser: null,
        multiUserMode: true,
      });

      expect(result).toEqual({
        success: false,
        error: "You do not have permission to update workspace prompts.",
        status: 403,
      });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.update).not.toHaveBeenCalled();
    });

    it("denies a workspaces.manage user who cannot access the target workspace", async () => {
      Workspace.getWithUser.mockResolvedValue(null);

      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
        currentUser: WORKSPACE_MANAGER_USER,
      });

      expect(result).toEqual({
        success: false,
        error: "Workspace not found",
        status: 404,
      });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.getWithUser).toHaveBeenCalledWith(
        WORKSPACE_MANAGER_USER,
        { slug: TARGET_WORKSPACE.slug },
        { includeDocuments: false }
      );
      expect(Workspace.update).not.toHaveBeenCalled();
      expect(Workspace.trackChange).not.toHaveBeenCalled();
    });

    it.each([undefined, null, 0, -1, "8", { not: -1 }])(
      "fails closed when a non-viewAll currentUser has invalid id %p",
      async (badId) => {
        const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
          workspaceSlug: TARGET_WORKSPACE.slug,
          currentUser: {
            id: badId,
            role: "hub-workspace-manager",
            permissions: [
              PERMISSIONS.communityHubManage,
              PERMISSIONS.workspacesManage,
            ],
          },
        });

        expect(result).toEqual({
          success: false,
          error: "Workspace not found",
          status: 404,
        });
        expect(Workspace.get).not.toHaveBeenCalled();
        expect(Workspace.getWithUser).not.toHaveBeenCalled();
        expect(Workspace.update).not.toHaveBeenCalled();
      }
    );

    it("allows a workspaces.manage user on an accessible workspace and tracks prompt history", async () => {
      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: ` ${TARGET_WORKSPACE.slug} `,
        currentUser: WORKSPACE_MANAGER_USER,
      });

      expect(result).toEqual({ success: true, error: null });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.getWithUser).toHaveBeenCalledWith(
        WORKSPACE_MANAGER_USER,
        { slug: TARGET_WORKSPACE.slug },
        { includeDocuments: false }
      );
      expect(Workspace.update).toHaveBeenCalledWith(TARGET_WORKSPACE.id, {
        openAiPrompt: SYSTEM_PROMPT_ITEM.prompt,
      });
      expect(Workspace.trackChange).toHaveBeenCalledWith(
        TARGET_WORKSPACE,
        { openAiPrompt: SYSTEM_PROMPT_ITEM.prompt },
        WORKSPACE_MANAGER_USER
      );
    });

    it.each([
      ["admin", ADMIN_USER],
      [
        "custom role with workspaces.manage + workspaces.viewAll without id",
        {
          role: "global-ws-manager",
          permissions: [
            PERMISSIONS.communityHubManage,
            PERMISSIONS.workspacesManage,
            PERMISSIONS.workspacesViewAll,
          ],
        },
      ],
    ])("allows %s via Workspace.getWithUser", async (_label, user) => {
      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
        currentUser: user,
      });

      expect(result).toEqual({ success: true, error: null });
      expect(Workspace.get).not.toHaveBeenCalled();
      expect(Workspace.getWithUser).toHaveBeenCalledWith(
        user,
        { slug: TARGET_WORKSPACE.slug },
        { includeDocuments: false }
      );
      expect(Workspace.trackChange).toHaveBeenCalledWith(
        TARGET_WORKSPACE,
        { openAiPrompt: SYSTEM_PROMPT_ITEM.prompt },
        user
      );
    });
  });

  describe("system-prompt in single-user mode", () => {
    it("uses Workspace.get, updates openAiPrompt, and tracks prompt history", async () => {
      const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
        workspaceSlug: TARGET_WORKSPACE.slug,
      });

      expect(result).toEqual({ success: true, error: null });
      expect(Workspace.get).toHaveBeenCalledWith(
        { slug: TARGET_WORKSPACE.slug },
        { includeDocuments: false }
      );
      expect(Workspace.getWithUser).not.toHaveBeenCalled();
      expect(Workspace.update).toHaveBeenCalledWith(TARGET_WORKSPACE.id, {
        openAiPrompt: SYSTEM_PROMPT_ITEM.prompt,
      });
      expect(Workspace.trackChange).toHaveBeenCalledWith(
        TARGET_WORKSPACE,
        { openAiPrompt: SYSTEM_PROMPT_ITEM.prompt },
        null
      );
    });
  });

  describe("system-prompt validation and update errors", () => {
    it.each([undefined, null, "", "   ", 123, {}])(
      "rejects invalid workspaceSlug %p before touching workspaces",
      async (workspaceSlug) => {
        const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
          workspaceSlug,
        });

        expect(result).toEqual({
          success: false,
          error: "Workspace slug is required",
          status: 400,
        });
        expect(Workspace.get).not.toHaveBeenCalled();
        expect(Workspace.update).not.toHaveBeenCalled();
      }
    );

    it.each([undefined, null, "", "   ", 123, {}])(
      "rejects invalid item.prompt %p without overwriting existing prompt",
      async (prompt) => {
        const result = await CommunityHub.applyItem(
          { ...SYSTEM_PROMPT_ITEM, prompt },
          { workspaceSlug: TARGET_WORKSPACE.slug }
        );

        expect(result).toEqual({
          success: false,
          error: "System prompt is required",
          status: 400,
        });
        expect(Workspace.get).not.toHaveBeenCalled();
        expect(Workspace.update).not.toHaveBeenCalled();
      }
    );

    it.each([
      [
        { workspace: null, message: "Database write failed" },
        "Database write failed",
      ],
      [
        { workspace: { id: 42 }, message: "No valid fields to update!" },
        "No valid fields to update!",
      ],
      [{ workspace: null, message: null }, "Failed to update workspace"],
    ])(
      "propagates Workspace.update error %p and skips Workspace.trackChange",
      async (updateResult, expectedError) => {
        Workspace.update.mockResolvedValue(updateResult);

        const result = await CommunityHub.applyItem(SYSTEM_PROMPT_ITEM, {
          workspaceSlug: TARGET_WORKSPACE.slug,
        });

        expect(result).toEqual({
          success: false,
          error: expectedError,
          status: 500,
        });
        expect(Workspace.trackChange).not.toHaveBeenCalled();
      }
    );
  });

  describe("slash-command non-regression", () => {
    it("allows a communityHub.manage-only user to import a slash command", async () => {
      SystemSettings.isMultiUserMode.mockResolvedValue(true);

      const result = await CommunityHub.applyItem(SLASH_COMMAND_ITEM, {
        currentUser: HUB_ONLY_USER,
      });

      expect(result).toEqual({ success: true, error: null });
      expect(SlashCommandPresets.create).toHaveBeenCalledWith(
        HUB_ONLY_USER.id,
        {
          command: "/review",
          prompt: SLASH_COMMAND_ITEM.prompt,
          description: SLASH_COMMAND_ITEM.description,
        }
      );
    });
  });
});

describe("POST /community-hub/apply endpoint", () => {
  const applyHandler = getApplyHandler();

  beforeEach(() => resetMocks({ multiUser: true }));
  afterEach(() => jest.restoreAllMocks());

  it("returns 403 and ignores spoofed options for a communityHub.manage-only user", async () => {
    const request = {
      body: {
        options: {
          workspaceSlug: TARGET_WORKSPACE.slug,
          currentUser: ADMIN_USER,
          multiUserMode: false,
        },
      },
    };
    const response = mockResponse({
      user: HUB_ONLY_USER,
      multiUserMode: true,
      bundleItem: SYSTEM_PROMPT_ITEM,
    });

    await applyHandler(request, response);

    expect(response.statusCode).toBe(403);
    expect(response.body).toEqual({
      success: false,
      error: "You do not have permission to update workspace prompts.",
    });
    expect(Workspace.update).not.toHaveBeenCalled();
    expect(Telemetry.sendTelemetry).not.toHaveBeenCalled();
    expect(EventLogs.logEvent).not.toHaveBeenCalled();
  });

  it("returns 404 when a workspaces.manage user targets an inaccessible workspace", async () => {
    Workspace.getWithUser.mockResolvedValue(null);
    const response = mockResponse({
      user: WORKSPACE_MANAGER_USER,
      multiUserMode: true,
      bundleItem: SYSTEM_PROMPT_ITEM,
    });

    await applyHandler(
      { body: { options: { workspaceSlug: TARGET_WORKSPACE.slug } } },
      response
    );

    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({
      success: false,
      error: "Workspace not found",
    });
    expect(Workspace.update).not.toHaveBeenCalled();
    expect(Telemetry.sendTelemetry).not.toHaveBeenCalled();
    expect(EventLogs.logEvent).not.toHaveBeenCalled();
  });

  it("returns 200 and logs telemetry/events when an authorized user applies a system prompt", async () => {
    const response = mockResponse({
      user: WORKSPACE_MANAGER_USER,
      multiUserMode: true,
      bundleItem: SYSTEM_PROMPT_ITEM,
    });

    await applyHandler(
      { body: { options: { workspaceSlug: TARGET_WORKSPACE.slug } } },
      response
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ success: true, error: null });
    expect(Workspace.getWithUser).toHaveBeenCalledWith(
      WORKSPACE_MANAGER_USER,
      { slug: TARGET_WORKSPACE.slug },
      { includeDocuments: false }
    );
    expect(Workspace.trackChange).toHaveBeenCalledWith(
      TARGET_WORKSPACE,
      { openAiPrompt: SYSTEM_PROMPT_ITEM.prompt },
      WORKSPACE_MANAGER_USER
    );
    expect(Telemetry.sendTelemetry).toHaveBeenCalledWith(
      "community_hub_import",
      {
        itemType: SYSTEM_PROMPT_ITEM.itemType,
        visibility: SYSTEM_PROMPT_ITEM.visibility,
      }
    );
    expect(EventLogs.logEvent).toHaveBeenCalledWith(
      "community_hub_import",
      {
        itemId: SYSTEM_PROMPT_ITEM.id,
        itemType: SYSTEM_PROMPT_ITEM.itemType,
      },
      WORKSPACE_MANAGER_USER.id
    );
  });

  it("strips spoofed currentUser/multiUserMode in single-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    const response = mockResponse({
      user: undefined,
      multiUserMode: false,
      bundleItem: SYSTEM_PROMPT_ITEM,
    });

    await applyHandler(
      {
        body: {
          options: {
            workspaceSlug: TARGET_WORKSPACE.slug,
            currentUser: HUB_ONLY_USER,
            multiUserMode: true,
          },
        },
      },
      response
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ success: true, error: null });
    expect(Workspace.get).toHaveBeenCalledWith(
      { slug: TARGET_WORKSPACE.slug },
      { includeDocuments: false }
    );
    expect(Workspace.getWithUser).not.toHaveBeenCalled();
  });

  it.each([null, [], "bad"])(
    "handles malformed options %p without crashing",
    async (badOptions) => {
      const response = mockResponse({
        user: WORKSPACE_MANAGER_USER,
        multiUserMode: true,
        bundleItem: SYSTEM_PROMPT_ITEM,
      });

      await applyHandler({ body: { options: badOptions } }, response);

      expect(response.statusCode).toBe(400);
      expect(response.body).toEqual({
        success: false,
        error: "Workspace slug is required",
      });
    }
  );

  it("returns 400 when bundleItem is missing", async () => {
    const response = mockResponse({
      user: WORKSPACE_MANAGER_USER,
      multiUserMode: true,
      bundleItem: null,
    });

    await applyHandler({ body: {} }, response);

    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: "Item is required",
    });
  });
});
