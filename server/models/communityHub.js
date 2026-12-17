const ImportedPlugin = require("../utils/agents/imported");
const { PERMISSIONS, userCan } = require("../utils/permissions");

/**
 * An interface to the AnythingLLM Community Hub external API.
 */
const CommunityHub = {
  importPrefix: "allm-community-id",
  apiBase:
    process.env.NODE_ENV === "development"
      ? "http://127.0.0.1:5001/anythingllm-hub/us-central1/external/v1"
      : "https://hub.external.anythingllm.com/v1",
  supportedStaticItemTypes: ["system-prompt", "agent-flow", "slash-command"],

  /**
   * Validate an import ID and return the entity type and ID.
   * @param {string} importId - The import ID to validate.
   * @returns {{entityType: string | null, entityId: string | null}}
   */
  validateImportId: function (importId) {
    if (
      !importId ||
      !importId.startsWith(this.importPrefix) ||
      importId.split(":").length !== 3
    )
      return { entityType: null, entityId: null };
    const [_, entityType, entityId] = importId.split(":");
    if (!entityType || !entityId) return { entityType: null, entityId: null };
    return {
      entityType: String(entityType).trim(),
      entityId: String(entityId).trim(),
    };
  },

  /**
   * Fetch the explore items from the community hub that are publicly available.
   * @returns {Promise<{agentSkills: {items: [], hasMore: boolean, totalCount: number}, systemPrompts: {items: [], hasMore: boolean, totalCount: number}, slashCommands: {items: [], hasMore: boolean, totalCount: number}}>}
   */
  fetchExploreItems: async function () {
    return await fetch(`${this.apiBase}/explore`, {
      method: "GET",
    })
      .then((response) => response.json())
      .catch((error) => {
        console.error("Error fetching explore items:", error);
        return {
          agentSkills: {
            items: [],
            hasMore: false,
            totalCount: 0,
          },
          systemPrompts: {
            items: [],
            hasMore: false,
            totalCount: 0,
          },
          slashCommands: {
            items: [],
            hasMore: false,
            totalCount: 0,
          },
        };
      });
  },

  /**
   * Fetch a bundle item from the community hub.
   * Bundle items are entities that require a downloadURL to be fetched from the community hub.
   * so we can unzip and import them to the AnythingLLM instance.
   * @param {string} importId - The import ID of the item.
   * @returns {Promise<{url: string | null, item: object | null, error: string | null}>}
   */
  getBundleItem: async function (importId) {
    const { entityType, entityId } = this.validateImportId(importId);
    if (!entityType || !entityId)
      return { item: null, error: "Invalid import ID" };

    const { SystemSettings } = require("./systemSettings");
    const { connectionKey } = await SystemSettings.hubSettings();
    const { url, item, error } = await fetch(
      `${this.apiBase}/${entityType}/${entityId}/pull`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          ...(connectionKey
            ? { Authorization: `Bearer ${connectionKey}` }
            : {}),
        },
      }
    )
      .then((response) => response.json())
      .catch((error) => {
        console.error(
          `Error fetching bundle item for import ID ${importId}:`,
          error
        );
        return { url: null, item: null, error: error.message };
      });
    return { url, item, error };
  },

  /**
   * Apply an item to the AnythingLLM instance. Used for simple items like slash commands and system prompts.
   * @param {object} item - The item to apply.
   * @param {object} options - Additional options for applying the item.
   * @param {object|null} options.currentUser - The current user object.
   * @param {boolean} [options.multiUserMode] - Whether multi-user mode is active.
   * @returns {Promise<{success: boolean, error: string | null, status?: number}>}
   */
  applyItem: async function (item, options = {}) {
    if (!item)
      return { success: false, error: "Item is required", status: 400 };

    if (item.itemType === "system-prompt") {
      const { SystemSettings } = require("./systemSettings");
      const isMultiUser =
        Boolean(options?.currentUser) ||
        Boolean(options?.multiUserMode) ||
        (await SystemSettings.isMultiUserMode());

      if (
        isMultiUser &&
        (!options?.currentUser ||
          !userCan(options.currentUser, PERMISSIONS.workspacesManage))
      ) {
        return {
          success: false,
          error: "You do not have permission to update workspace prompts.",
          status: 403,
        };
      }

      const workspaceSlug =
        typeof options?.workspaceSlug === "string"
          ? options.workspaceSlug.trim()
          : "";
      if (!workspaceSlug)
        return {
          success: false,
          error: "Workspace slug is required",
          status: 400,
        };

      if (typeof item.prompt !== "string" || !item.prompt.trim())
        return {
          success: false,
          error: "System prompt is required",
          status: 400,
        };

      const { Workspace } = require("./workspace");
      let workspace = null;
      if (!isMultiUser) {
        workspace = await Workspace.get(
          { slug: workspaceSlug },
          { includeDocuments: false }
        );
      } else if (
        userCan(options.currentUser, PERMISSIONS.workspacesViewAll) ||
        (Number.isInteger(options.currentUser?.id) &&
          options.currentUser.id > 0)
      ) {
        workspace = await Workspace.getWithUser(
          options.currentUser,
          { slug: workspaceSlug },
          { includeDocuments: false }
        );
      }
      if (!workspace)
        return { success: false, error: "Workspace not found", status: 404 };

      const { workspace: updatedWorkspace, message } = await Workspace.update(
        workspace.id,
        { openAiPrompt: item.prompt }
      );
      if (!updatedWorkspace || message) {
        return {
          success: false,
          error: message || "Failed to update workspace",
          status: 500,
        };
      }

      await Workspace.trackChange(
        workspace,
        { openAiPrompt: item.prompt },
        options?.currentUser ?? null
      );
      return { success: true, error: null };
    }

    if (item.itemType === "slash-command") {
      const { SlashCommandPresets } = require("./slashCommandsPresets");
      const { isReservedCommand } = require("../utils/chats");
      const command = SlashCommandPresets.formatCommand(String(item.command));
      if (isReservedCommand(command))
        return {
          success: false,
          error:
            "Cannot import a preset with a command that matches a system command",
        };

      await SlashCommandPresets.create(options?.currentUser?.id, {
        command,
        prompt: String(item.prompt),
        description: String(item.description),
      });
      return { success: true, error: null };
    }

    return {
      success: false,
      error: "Unsupported item type. Nothing to apply.",
    };
  },

  /**
   * Import a bundle item to the AnythingLLM instance by downloading the zip file and importing it.
   * or whatever the item type requires.
   * @param {{url: string, item: object}} params
   * @returns {Promise<{success: boolean, error: string | null}>}
   */
  importBundleItem: async function ({ url, item }) {
    if (item.itemType === "agent-skill") {
      const { success, error } =
        await ImportedPlugin.importCommunityItemFromUrl(url, item);
      return { success, error };
    }

    return {
      success: false,
      error: "Unsupported item type. Nothing to import.",
    };
  },

  fetchUserItems: async function (connectionKey) {
    if (!connectionKey) return { createdByMe: {}, teamItems: [] };

    return await fetch(`${this.apiBase}/items`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connectionKey}`,
      },
    })
      .then((response) => response.json())
      .catch((error) => {
        console.error("Error fetching user items:", error);
        return { createdByMe: {}, teamItems: [] };
      });
  },

  /**
   * Create a new item in the community hub - Only supports STATIC items for now.
   * @param {string} itemType - The type of item to create
   * @param {object} data - The item data
   * @param {string} connectionKey - The hub connection key
   * @returns {Promise<{success: boolean, error: string | null}>}
   */
  createStaticItem: async function (itemType, data, connectionKey) {
    if (!connectionKey)
      return { success: false, error: "Connection key is required" };
    if (!this.supportedStaticItemTypes.includes(itemType))
      return { success: false, error: "Unsupported item type" };

    // If the item has special considerations or preprocessing, we can delegate that below before sending the request.
    // eg: Agent flow files and such.

    return await fetch(`${this.apiBase}/${itemType}/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connectionKey}`,
      },
      body: JSON.stringify(data),
    })
      .then((response) => response.json())
      .then((result) => {
        if (!!result.error) throw new Error(result.error || "Unknown error");
        return { success: true, error: null, itemId: result.item.id };
      })
      .catch((error) => {
        console.error(`Error creating ${itemType}:`, error);
        return { success: false, error: error.message };
      });
  },
};

module.exports = { CommunityHub };
