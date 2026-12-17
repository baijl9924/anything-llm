jest.mock("../../../../models/mobileDevice", () => ({
  MobileDevice: { get: jest.fn() },
}));
jest.mock("../../../../models/systemSettings", () => ({
  SystemSettings: { isMultiUserMode: jest.fn() },
}));
jest.mock("../../../../models/user", () => ({
  User: { get: jest.fn() },
}));

const { MobileDevice } = require("../../../../models/mobileDevice");
const { SystemSettings } = require("../../../../models/systemSettings");
const { User } = require("../../../../models/user");
const {
  validDeviceToken,
} = require("../../../../endpoints/mobile/middleware/index");

describe("validDeviceToken", () => {
  function mockRequest(token) {
    return {
      header: jest.fn((name) =>
        name === "x-anythingllm-mobile-device-token" ? token : undefined
      ),
    };
  }

  function mockResponse() {
    return {
      locals: {},
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
  });

  it("rejects requests without a device token header", async () => {
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest(undefined), response, next);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error: "Device token is required",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects unknown or unapproved devices", async () => {
    const next = jest.fn();

    MobileDevice.get.mockResolvedValueOnce(null);
    const missingResponse = mockResponse();
    await validDeviceToken(mockRequest("bad-token"), missingResponse, next);
    expect(missingResponse.status).toHaveBeenCalledWith(400);
    expect(missingResponse.json).toHaveBeenCalledWith({
      error: "Device not found",
    });

    MobileDevice.get.mockResolvedValueOnce({
      id: 1,
      token: "pending-token",
      approved: false,
      userId: 7,
    });
    const unapprovedResponse = mockResponse();
    await validDeviceToken(
      mockRequest("pending-token"),
      unapprovedResponse,
      next
    );
    expect(unapprovedResponse.status).toHaveBeenCalledWith(400);
    expect(unapprovedResponse.json).toHaveBeenCalledWith({
      error: "Device not approved",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a device without a userId in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    MobileDevice.get.mockResolvedValue({
      id: 1,
      token: "orphaned-token",
      approved: true,
      userId: null,
    });
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest("orphaned-token"), response, next);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error: "Device is not associated with a user",
    });
    expect(User.get).not.toHaveBeenCalled();
    expect(response.locals.user).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a device whose user no longer exists in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    MobileDevice.get.mockResolvedValue({
      id: 1,
      token: "tok",
      approved: true,
      userId: 42,
    });
    User.get.mockResolvedValue(null);
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest("tok"), response, next);

    expect(User.get).toHaveBeenCalledWith({ id: 42 });
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({ error: "User not found" });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a suspended user in multi-user mode", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    MobileDevice.get.mockResolvedValue({
      id: 1,
      token: "tok",
      approved: true,
      userId: 42,
    });
    User.get.mockResolvedValue({
      id: 42,
      username: "alice",
      role: "default",
      suspended: 1,
      permissions: ["documents.attach"],
    });
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest("tok"), response, next);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error: "User is suspended.",
    });
    expect(response.locals.user).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it("hydrates the user via User.get with permissions in multi-user mode without joining raw user fields", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    const device = {
      id: 1,
      token: "tok",
      approved: true,
      userId: 7,
    };
    const hydratedUser = {
      id: 7,
      username: "ops",
      role: "ops-custom",
      suspended: 0,
      dailyMessageLimit: 20,
      permissions: ["workspaces.viewAll"],
    };
    MobileDevice.get.mockResolvedValue(device);
    User.get.mockResolvedValue(hydratedUser);
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest("tok"), response, next);

    expect(MobileDevice.get).toHaveBeenCalledWith({ token: "tok" });
    expect(User.get).toHaveBeenCalledWith({ id: 7 });
    expect(response.locals.multiUserMode).toBe(true);
    expect(response.locals.user).toEqual(hydratedUser);
    expect(response.locals.device).toEqual(device);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("allows an approved device in single-user mode without attaching a user", async () => {
    SystemSettings.isMultiUserMode.mockResolvedValue(false);
    const device = {
      id: 2,
      token: "single-tok",
      approved: true,
      userId: 7,
    };
    MobileDevice.get.mockResolvedValue(device);
    const response = mockResponse();
    const next = jest.fn();

    await validDeviceToken(mockRequest("single-tok"), response, next);

    expect(MobileDevice.get).toHaveBeenCalledWith({ token: "single-tok" });
    expect(User.get).not.toHaveBeenCalled();
    expect(response.locals.multiUserMode).toBe(false);
    expect(response.locals.user).toBeUndefined();
    expect(response.locals.device).toEqual(device);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("fails closed with 500 if user lookup throws", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    SystemSettings.isMultiUserMode.mockResolvedValue(true);
    MobileDevice.get.mockResolvedValue({
      id: 1,
      token: "tok",
      approved: true,
      userId: 7,
    });
    User.get.mockRejectedValue(new Error("db offline"));
    const response = mockResponse();
    const next = jest.fn();

    try {
      await validDeviceToken(mockRequest("tok"), response, next);
    } finally {
      errorSpy.mockRestore();
    }

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: "Invalid middleware response",
    });
    expect(next).not.toHaveBeenCalled();
  });
});
