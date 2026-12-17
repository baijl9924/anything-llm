/* eslint-env jest */
jest.mock("../../../../../../models/systemSettings", () => ({
  SystemSettings: { isMultiUserMode: jest.fn().mockResolvedValue(false) },
}));
jest.mock("../../../../../../models/scheduledJob", () => ({
  ScheduledJob: {
    availableTools: jest.fn().mockResolvedValue([]),
    isValidCron: jest.fn().mockReturnValue(true),
    canActivate: jest.fn().mockResolvedValue({ allowed: true }),
    create: jest.fn(),
  },
}));
jest.mock("../../../../../../utils/BackgroundWorkers", () => ({
  BackgroundService: jest.fn().mockImplementation(() => ({
    addScheduledJob: jest.fn(),
  })),
}));

const { SystemSettings } = require("../../../../../../models/systemSettings");
const { ScheduledJob } = require("../../../../../../models/scheduledJob");
const {
  createScheduledJob,
} = require("../../../../../../utils/agents/aibitat/plugins/create-scheduled-job");

function setupPlugin() {
  const aibitat = {
    introspect: jest.fn(),
    handlerProps: {
      log: jest.fn(),
      invocation: { user_id: 1 },
    },
    socket: { send: jest.fn() },
    function(config) {
      this._fn = config;
    },
  };
  createScheduledJob.plugin.call(createScheduledJob).setup(aibitat);
  return {
    aibitat,
    handler: aibitat._fn.handler.bind(aibitat._fn),
    execute: aibitat._fn.execute.bind(aibitat._fn),
  };
}

describe("create-scheduled-job multi-user guard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    ScheduledJob.availableTools.mockResolvedValue([]);
  });

  it("refuses handler execution in multi-user mode before listing or creating jobs", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    const { handler } = setupPlugin();

    const listResult = await handler({ listTools: true });
    const createResult = await handler({
      name: "Daily summary",
      prompt: "Summarize",
      schedule: "0 9 * * *",
    });

    expect(listResult).toMatch(/multi-user mode/i);
    expect(createResult).toMatch(/multi-user mode/i);
    expect(ScheduledJob.availableTools).not.toHaveBeenCalled();
    expect(ScheduledJob.create).not.toHaveBeenCalled();
  });

  it("refuses direct execute() calls in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    const { execute } = setupPlugin();

    const result = await execute({ listTools: true });

    expect(result).toMatch(/multi-user mode/i);
    expect(ScheduledJob.availableTools).not.toHaveBeenCalled();
  });

  it("allows listing tools in single-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    const { handler } = setupPlugin();

    const result = await handler({ listTools: true });

    expect(ScheduledJob.availableTools).toHaveBeenCalledTimes(1);
    expect(result).toContain("Tools available to scheduled jobs");
  });
});
