/* eslint-env jest */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const bodyParser = require("body-parser");

// Place STORAGE_DIR two levels below tmpRoot so `path.resolve(STORAGE_DIR, "../../collector/hotdir")`
// resolves inside the isolated temp directory instead of the repository hotdir.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "upload-cleanup-"));
const storageDir = path.join(tmpRoot, "server", "storage");
const hotdir = path.join(tmpRoot, "collector", "hotdir");
fs.mkdirSync(storageDir, { recursive: true });
fs.mkdirSync(hotdir, { recursive: true });
const prevEnv = {
  STORAGE_DIR: process.env.STORAGE_DIR,
  JWT_SECRET: process.env.JWT_SECRET,
  AUTH_TOKEN: process.env.AUTH_TOKEN,
};
process.env.STORAGE_DIR = storageDir;
process.env.JWT_SECRET = "test-jwt-secret";
delete process.env.AUTH_TOKEN;

jest.mock("pkce-challenge", () => ({
  default: async () => ({ code_verifier: "", code_challenge: "" }),
}));
jest.mock("../../utils/helpers/modelPricing", () => ({
  MODEL_PRICING: {},
}));

const WORKSPACES = [
  { id: 1, slug: "granted" },
  { id: 2, slug: "other" },
];

const mockMultiUser = jest.fn().mockResolvedValue(false);
const mockKeys = {};
const mockUsers = {
  1: { id: 1, username: "manager", role: "manager", suspended: 0 },
};

jest.mock("../../models/systemSettings", () => ({
  SystemSettings: { isMultiUserMode: mockMultiUser },
}));
jest.mock("../../models/apiKeys", () => ({
  ApiKey: {
    ...jest.requireActual("../../models/apiKeys").ApiKey,
    getBySecret: jest.fn(async (secret) => mockKeys[secret] ?? null),
  },
}));
jest.mock("../../models/user", () => ({
  User: {
    get: jest.fn(async ({ id }) => mockUsers[id] ?? null),
  },
}));
jest.mock("../../models/workspace", () => ({
  Workspace: {
    get: jest.fn(
      async ({ slug }) => WORKSPACES.find((w) => w.slug === slug) ?? null
    ),
    getWithUser: jest.fn(async (user, { slug }) => {
      if (user?.id === 1 && slug === "granted") return WORKSPACES[0];
      return null;
    }),
    where: jest.fn(async ({ slug }) =>
      WORKSPACES.filter((w) => slug.in.includes(w.slug))
    ),
  },
}));
jest.mock("../../models/documents", () => ({
  Document: {
    addDocuments: jest
      .fn()
      .mockResolvedValue({ failedToEmbed: [], errors: [] }),
    api: {
      uploadToWorkspace: jest.fn().mockResolvedValue({ success: true }),
    },
  },
}));
jest.mock("../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn().mockResolvedValue() },
}));
jest.mock("../../models/eventLogs", () => ({
  EventLogs: { logEvent: jest.fn().mockResolvedValue() },
}));
jest.mock("../../models/workspaceThread", () => ({
  WorkspaceThread: { get: jest.fn().mockResolvedValue(null) },
}));
jest.mock("../../models/workspaceParsedFiles", () => ({
  WorkspaceParsedFiles: {
    createMany: jest.fn().mockResolvedValue({ files: [], error: null }),
  },
}));

const mockPurgeDocument = jest.fn().mockResolvedValue();
jest.mock("../../utils/files/purgeDocument", () => ({
  purgeDocument: mockPurgeDocument,
  purgeFolder: jest.fn().mockResolvedValue(),
}));

const mockCollectorOnline = jest.fn();
const mockCollectorProcessDocument = jest.fn();
const mockCollectorParseDocument = jest.fn();
jest.mock("../../utils/collectorApi", () => ({
  CollectorApi: jest.fn().mockImplementation(() => ({
    online: mockCollectorOnline,
    processDocument: mockCollectorProcessDocument,
    parseDocument: mockCollectorParseDocument,
    log: jest.fn(),
  })),
}));

const filesUtils = require("../../utils/files");
const { handleFileUpload } = require("../../utils/files/multer");
const { validWorkspaceSlug } = require("../../utils/middleware/validWorkspace");
const {
  validUploadWorkspaces,
} = require("../../utils/middleware/apiKeyScopes");
const { makeJWT } = require("../../utils/http");
const { workspaceEndpoints } = require("../../endpoints/workspaces");
const {
  workspaceParsedFilesEndpoints,
} = require("../../endpoints/workspacesParsedFiles");
const { apiDocumentEndpoints } = require("../../endpoints/api/document");

const scoped = (scopes, workspaceIds = null) => ({
  scope: JSON.stringify(scopes),
  scopeConfig: workspaceIds ? JSON.stringify({ workspaceIds }) : null,
});

function clearHotdir() {
  for (const entry of fs.readdirSync(hotdir)) {
    fs.rmSync(path.join(hotdir, entry), { recursive: true, force: true });
  }
}

function listHotdir() {
  return fs.readdirSync(hotdir);
}

function buildMultipartForm({ fields = [], includeFile = true } = {}) {
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  if (includeFile) {
    form.append(
      "file",
      new Blob(["hello anythingllm"], { type: "text/plain" }),
      "sample.txt"
    );
  }
  return form;
}

describe("upload validation and hotdir cleanup", () => {
  let server;
  let baseUrl;
  let workspaceRouter;

  beforeAll(async () => {
    const app = express();
    app.use(bodyParser.text());
    app.use(bodyParser.json());
    workspaceRouter = express.Router();
    workspaceEndpoints(workspaceRouter);
    workspaceParsedFilesEndpoints(workspaceRouter);
    apiDocumentEndpoints(workspaceRouter);
    app.use(workspaceRouter);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    clearHotdir();
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockMultiUser.mockResolvedValue(false);
    mockCollectorOnline.mockResolvedValue(true);
    mockCollectorProcessDocument.mockResolvedValue({
      success: true,
      reason: null,
      documents: [],
    });
    mockCollectorParseDocument.mockResolvedValue({
      success: true,
      reason: null,
      documents: [],
    });
    mockKeys.full = { scope: null, scopeConfig: null };
    mockKeys.limited = scoped(["documents"], [1]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("removeHotdirFile", () => {
    it("unlinks a regular file strictly inside hotdir", () => {
      const target = path.join(hotdir, "abc-sample.txt");
      fs.writeFileSync(target, "temp upload");

      expect(filesUtils.removeHotdirFile(target)).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
      expect(filesUtils.removeHotdirFile(target)).toBe(false);
    });

    it("refuses to unlink paths outside hotdir, reserved markers, directories, and symlinks", () => {
      const outside = path.join(tmpRoot, "outside.txt");
      fs.writeFileSync(outside, "keep");

      const siblingDir = path.join(tmpRoot, "collector", "hotdir-other");
      fs.mkdirSync(siblingDir, { recursive: true });
      const siblingFile = path.join(siblingDir, "keep.txt");
      fs.writeFileSync(siblingFile, "keep");

      const reserved = path.join(hotdir, "__HOTDIR__.md");
      fs.writeFileSync(reserved, "reserved");
      const reservedLower = path.join(hotdir, "__hotdir__.md");
      fs.writeFileSync(reservedLower, "reserved");

      const subDir = path.join(hotdir, "nested");
      fs.mkdirSync(subDir, { recursive: true });
      const nestedFile = path.join(subDir, "nested.txt");
      fs.writeFileSync(nestedFile, "keep");

      const symlinkFile = path.join(hotdir, "link-to-outside.txt");
      fs.symlinkSync(outside, symlinkFile);

      const symlinkDir = path.join(hotdir, "link-dir");
      fs.symlinkSync(tmpRoot, symlinkDir);

      expect(filesUtils.removeHotdirFile(null)).toBe(false);
      expect(filesUtils.removeHotdirFile("")).toBe(false);
      expect(filesUtils.removeHotdirFile(123)).toBe(false);
      expect(filesUtils.removeHotdirFile(outside)).toBe(false);
      expect(
        filesUtils.removeHotdirFile(
          path.join(hotdir, "..", "..", "outside.txt")
        )
      ).toBe(false);
      expect(filesUtils.removeHotdirFile(siblingFile)).toBe(false);
      expect(filesUtils.removeHotdirFile(hotdir)).toBe(false);
      expect(filesUtils.removeHotdirFile(reserved)).toBe(false);
      expect(filesUtils.removeHotdirFile(reservedLower)).toBe(false);
      expect(filesUtils.removeHotdirFile(subDir)).toBe(false);
      expect(filesUtils.removeHotdirFile(nestedFile)).toBe(false);
      expect(filesUtils.removeHotdirFile(symlinkFile)).toBe(false);
      expect(
        filesUtils.removeHotdirFile(path.join(symlinkDir, "outside.txt"))
      ).toBe(false);

      expect(fs.existsSync(outside)).toBe(true);
      expect(fs.existsSync(siblingFile)).toBe(true);
      expect(fs.existsSync(reserved)).toBe(true);
      expect(fs.existsSync(reservedLower)).toBe(true);
      expect(fs.existsSync(nestedFile)).toBe(true);
      expect(fs.lstatSync(symlinkFile).isSymbolicLink()).toBe(true);
    });
  });

  describe("DELETE /workspace/:slug/remove-and-unembed", () => {
    it("does not mount handleFileUpload and mounts validWorkspaceSlug", () => {
      const layer = workspaceRouter.stack.find(
        (entry) =>
          entry.route?.path === "/workspace/:slug/remove-and-unembed" &&
          entry.route.methods.delete
      );
      expect(layer).toBeDefined();
      const handlers = layer.route.stack.map((s) => s.handle);
      expect(handlers).not.toContain(handleFileUpload);
      expect(handlers).toContain(validWorkspaceSlug);
    });

    it("rejects nonexistent and unauthorized workspaces without writing multipart files to hotdir", async () => {
      const missingRes = await fetch(
        `${baseUrl}/workspace/nonexistent/remove-and-unembed`,
        {
          method: "DELETE",
          body: buildMultipartForm(),
        }
      );
      expect(missingRes.status).toBe(404);
      expect(listHotdir()).toEqual([]);

      mockMultiUser.mockResolvedValue(true);
      const token = makeJWT({ id: 1 });
      const unauthorizedRes = await fetch(
        `${baseUrl}/workspace/other/remove-and-unembed`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
          body: buildMultipartForm(),
        }
      );
      expect(unauthorizedRes.status).toBe(404);
      expect(listHotdir()).toEqual([]);
    });

    it("does not write multipart uploads for a valid workspace and still purges JSON requests", async () => {
      const multipartRes = await fetch(
        `${baseUrl}/workspace/granted/remove-and-unembed`,
        {
          method: "DELETE",
          body: buildMultipartForm(),
        }
      );
      expect(multipartRes.status).toBe(400);
      expect(listHotdir()).toEqual([]);
      expect(mockPurgeDocument).not.toHaveBeenCalled();

      const jsonRes = await fetch(
        `${baseUrl}/workspace/granted/remove-and-unembed`,
        {
          method: "DELETE",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({
            documentLocation: "custom-documents/doc.json",
          }),
        }
      );
      expect(jsonRes.status).toBe(200);
      expect(mockPurgeDocument).toHaveBeenCalledWith(
        "custom-documents/doc.json"
      );
    });
  });

  describe("POST /v1/document/upload and /v1/document/upload/:folderName", () => {
    it.each(["/v1/document/upload", "/v1/document/upload/reports"])(
      "unlinks uploaded hotdir file when validateWorkspaceSlugQuery returns 422 on %s",
      async (route) => {
        const res = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { Authorization: "Bearer full" },
          body: buildMultipartForm({
            fields: [
              ["addToWorkspaces", "granted"],
              ["addToWorkspaces", "other"],
            ],
          }),
        });
        expect(res.status).toBe(422);
        expect(listHotdir()).toEqual([]);
      }
    );

    it.each([
      ["missing addToWorkspaces", "/v1/document/upload", []],
      [
        "unauthorized workspace",
        "/v1/document/upload/reports",
        [["addToWorkspaces", "other"]],
      ],
    ])(
      "unlinks uploaded hotdir file when validUploadWorkspaces returns 403 (%s)",
      async (_label, route, fields) => {
        const res = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { Authorization: "Bearer limited" },
          body: buildMultipartForm({ fields }),
        });
        expect(res.status).toBe(403);
        expect(listHotdir()).toEqual([]);
      }
    );

    it("refuses to unlink paths outside hotdir when validUploadWorkspaces rejects", async () => {
      const outside = path.join(tmpRoot, "protected.txt");
      fs.writeFileSync(outside, "do-not-delete");

      const req = {
        body: { addToWorkspaces: "other" },
        file: { path: outside },
      };
      const status = jest.fn().mockReturnThis();
      const json = jest.fn().mockReturnThis();
      const res = {
        locals: { apiKey: mockKeys.limited },
        status,
        json,
      };
      const next = jest.fn();

      await validUploadWorkspaces(req, res, next);
      expect(status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
      expect(fs.existsSync(outside)).toBe(true);
    });

    it("handles non-string addToWorkspaces and Workspace.where errors in validUploadWorkspaces without leaking hotdir files", async () => {
      const { Workspace } = require("../../models/workspace");
      const nullProto = Object.assign(Object.create(null), { a: "b" });
      const file1 = path.join(hotdir, "nullproto.txt");
      fs.writeFileSync(file1, "tmp");

      const status1 = jest.fn().mockReturnThis();
      const json1 = jest.fn().mockReturnThis();
      await validUploadWorkspaces(
        { body: { addToWorkspaces: nullProto }, file: { path: file1 } },
        { locals: { apiKey: mockKeys.limited }, status: status1, json: json1 },
        jest.fn()
      );
      expect(status1).toHaveBeenCalledWith(403);
      expect(fs.existsSync(file1)).toBe(false);

      const file2 = path.join(hotdir, "dberr.txt");
      fs.writeFileSync(file2, "tmp");
      Workspace.where.mockRejectedValueOnce(new Error("db failure"));

      const status2 = jest.fn().mockReturnThis();
      const json2 = jest.fn().mockReturnThis();
      const next2 = jest.fn();
      await validUploadWorkspaces(
        { body: { addToWorkspaces: "granted" }, file: { path: file2 } },
        { locals: { apiKey: mockKeys.limited }, status: status2, json: json2 },
        next2
      );
      expect(status2).toHaveBeenCalledWith(500);
      expect(json2).toHaveBeenCalledWith({
        success: false,
        error: "Could not validate workspace permissions.",
      });
      expect(next2).not.toHaveBeenCalled();
      expect(fs.existsSync(file2)).toBe(false);
    });

    it("does not throw SyntaxError on malformed text/plain body in validateWorkspaceSlugQuery", async () => {
      const res = await fetch(`${baseUrl}/v1/document/upload`, {
        method: "POST",
        headers: {
          Authorization: "Bearer full",
          "Content-Type": "text/plain",
        },
        body: "not-valid-json",
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
    });

    it.each(["/v1/document/upload", "/v1/document/upload/reports"])(
      "returns 400 when request.file is missing on %s",
      async (route) => {
        const res = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { Authorization: "Bearer full" },
          body: buildMultipartForm({ includeFile: false }),
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
      }
    );

    it.each(["/v1/document/upload", "/v1/document/upload/reports"])(
      "unlinks uploaded hotdir file when collector is offline on %s",
      async (route) => {
        mockCollectorOnline.mockResolvedValue(false);
        const res = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { Authorization: "Bearer full" },
          body: buildMultipartForm(),
        });
        expect(res.status).toBe(500);
        expect(listHotdir()).toEqual([]);
      }
    );

    it.each([
      "a%2Fb",
      "a%5Cb",
      "%20",
      "%5C..",
      "%5C.",
      ".%5C",
      "%2F%20..%20%2F",
      "%2F%20%20%2F",
    ])(
      "rejects invalid folderName %s with 400 before calling collector and unlinks hotdir file",
      async (encodedFolder) => {
        const res = await fetch(
          `${baseUrl}/v1/document/upload/${encodedFolder}`,
          {
            method: "POST",
            headers: { Authorization: "Bearer full" },
            body: buildMultipartForm(),
          }
        );
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
        expect(mockCollectorOnline).not.toHaveBeenCalled();
        expect(mockCollectorProcessDocument).not.toHaveBeenCalled();
        expect(listHotdir()).toEqual([]);
      }
    );

    it("unlinks uploaded hotdir file when Collector.processDocument fails", async () => {
      mockCollectorProcessDocument.mockResolvedValue({
        success: false,
        reason: "processing error",
        documents: [],
      });
      const res = await fetch(`${baseUrl}/v1/document/upload`, {
        method: "POST",
        headers: { Authorization: "Bearer full" },
        body: buildMultipartForm(),
      });
      expect(res.status).toBe(500);
      expect(listHotdir()).toEqual([]);
    });
  });

  describe("workspace upload routes cleanup and missing-file guard", () => {
    it.each([
      "/workspace/granted/upload",
      "/workspace/granted/upload-and-embed",
      "/workspace/granted/parse",
    ])("returns 400 when request.file is missing on %s", async (route) => {
      const res = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        body: buildMultipartForm({ includeFile: false }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
    });

    it.each([
      "/workspace/granted/upload",
      "/workspace/granted/upload-and-embed",
      "/workspace/granted/parse",
    ])(
      "unlinks uploaded hotdir file when collector is offline on %s",
      async (route) => {
        mockCollectorOnline.mockResolvedValue(false);
        const res = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          body: buildMultipartForm(),
        });
        expect(res.status).toBe(500);
        expect(listHotdir()).toEqual([]);
      }
    );

    it.each([
      ["nested path", [["folderName", "a/b"]]],
      ["backslash dotdot", [["folderName", "\\.."]]],
      ["spaced dotdot", [["folderName", "/ .. /"]]],
      [
        "duplicate folderName fields",
        [
          ["folderName", "reports"],
          ["folderName", "finance"],
        ],
      ],
      ["bracketed object folderName", [["folderName[a]", "b"]]],
    ])(
      "rejects invalid folderName (%s) on /workspace/:slug/upload before calling collector and unlinks hotdir file",
      async (_label, fields) => {
        const res = await fetch(`${baseUrl}/workspace/granted/upload`, {
          method: "POST",
          body: buildMultipartForm({ fields }),
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
        expect(body.error).not.toMatch(/primitive value/i);
        expect(mockCollectorOnline).not.toHaveBeenCalled();
        expect(mockCollectorProcessDocument).not.toHaveBeenCalled();
        expect(listHotdir()).toEqual([]);
      }
    );

    it("unlinks uploaded hotdir file when Collector.parseDocument fails on /workspace/:slug/parse", async () => {
      mockCollectorParseDocument.mockResolvedValue({
        success: false,
        reason: "parse error",
        documents: [],
      });
      const res = await fetch(`${baseUrl}/workspace/granted/parse`, {
        method: "POST",
        body: buildMultipartForm(),
      });
      expect(res.status).toBe(500);
      expect(listHotdir()).toEqual([]);
    });
  });
});
