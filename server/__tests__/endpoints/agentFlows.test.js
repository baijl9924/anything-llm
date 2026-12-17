/* eslint-env jest */
process.env.STORAGE_DIR = __dirname;
process.env.NODE_ENV = "test";

jest.mock("../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn().mockResolvedValue() },
}));
jest.mock("../../utils/middleware/validatedRequest", () => ({
  validatedRequest: (_req, _res, next) => next(),
}));
jest.mock("../../utils/middleware/multiUserProtected", () => ({
  flexPermissionValid: () => (_req, _res, next) => next(),
  PERMISSIONS: { agentSkillsManage: "agentSkillsManage" },
}));

const { AgentFlows } = require("../../utils/agentFlows");
const { agentFlowEndpoints } = require("../../endpoints/agentFlows");

function getPostHandler(targetPath) {
  let handler = null;
  const app = {
    post: (routePath, _middleware, fn) => {
      if (routePath === targetPath) handler = fn;
    },
    get: jest.fn(),
    delete: jest.fn(),
  };
  agentFlowEndpoints(app);
  return handler;
}

function createMockResponse() {
  const response = {
    statusCode: null,
    body: undefined,
    status: jest.fn((code) => {
      response.statusCode = code;
      return response;
    }),
    json: jest.fn((payload) => {
      response.body = payload;
      return response;
    }),
  };
  return response;
}

describe("agentFlows endpoints", () => {
  const saveHandler = getPostHandler("/agent-flows/save");
  const toggleHandler = getPostHandler("/agent-flows/:uuid/toggle");

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns 200 with fallback error instead of 500 when saveFlow returns null", async () => {
    const consoleErr = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    jest.spyOn(AgentFlows, "saveFlow").mockReturnValue(null);

    const response = createMockResponse();
    await saveHandler(
      { body: { name: "Flow", config: { steps: [] }, uuid: "bad-id" } },
      response
    );

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.body).toEqual({ flow: null, error: "Failed to save flow" });
    expect(consoleErr).not.toHaveBeenCalled();
  });

  it("returns saveFlow error or fallback when saveFlow returns success false", async () => {
    jest
      .spyOn(AgentFlows, "saveFlow")
      .mockReturnValueOnce({ success: false, error: "Unsupported blocks" })
      .mockReturnValueOnce({ success: false });

    const res1 = createMockResponse();
    await saveHandler(
      { body: { name: "Flow", config: { steps: [] }, uuid: "id-1" } },
      res1
    );
    expect(res1.status).toHaveBeenCalledWith(200);
    expect(res1.body).toEqual({ flow: null, error: "Unsupported blocks" });

    const res2 = createMockResponse();
    await saveHandler(
      { body: { name: "Flow", config: { steps: [] }, uuid: "id-2" } },
      res2
    );
    expect(res2.status).toHaveBeenCalledWith(200);
    expect(res2.body).toEqual({ flow: null, error: "Failed to save flow" });
  });

  it("guards null saveFlow return in POST /agent-flows/:uuid/toggle", async () => {
    const consoleErr = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    jest.spyOn(AgentFlows, "loadFlow").mockReturnValue({
      name: "Flow",
      uuid: "id-1",
      config: { active: true, steps: [] },
    });
    jest.spyOn(AgentFlows, "saveFlow").mockReturnValue(null);

    const response = createMockResponse();
    await toggleHandler(
      { params: { uuid: "id-1" }, body: { active: false } },
      response
    );

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.body).toEqual({
      success: false,
      error: "Failed to update flow",
    });
    expect(consoleErr).not.toHaveBeenCalled();
  });
});
