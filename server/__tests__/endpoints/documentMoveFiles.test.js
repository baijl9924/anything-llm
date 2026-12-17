/* eslint-env jest */
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const express = require("express");
const bodyParser = require("body-parser");

// Force non-development mode before loading utils/files so documentsPath always
// points inside STORAGE_DIR rather than server/storage/documents.
process.env.NODE_ENV = "test";
const STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "move-files-test-"));
process.env.STORAGE_DIR = STORAGE_DIR;

let mockEmbeddedDocs = [];
let mockEmbeddedError = null;

jest.mock("../../models/documents", () => ({
  Document: {
    embeddedDocpaths: jest.fn(
      async (docPaths = [], { caseInsensitive = false } = {}) => {
        if (mockEmbeddedError) throw mockEmbeddedError;
        if (!Array.isArray(docPaths) || docPaths.length === 0) return [];
        if (caseInsensitive) {
          return [...new Set(mockEmbeddedDocs.map((doc) => doc.docpath))];
        }
        const docpathSet = new Set(docPaths);
        const filenameSet = new Set(
          docPaths.map((p) => p.split("/").pop()).filter(Boolean)
        );
        return [
          ...new Set(
            mockEmbeddedDocs
              .filter(
                (doc) =>
                  docpathSet.has(doc.docpath) ||
                  filenameSet.has(doc.docpath.split(/[/\\]/).pop())
              )
              .map((doc) => doc.docpath)
          ),
        ];
      }
    ),
  },
}));

jest.mock("../../utils/middleware/validatedRequest", () => ({
  validatedRequest: (_req, _res, next) => next(),
}));

jest.mock("../../utils/middleware/multiUserProtected", () => ({
  flexPermissionValid: () => (_req, _res, next) => next(),
  PERMISSIONS: { documentsManage: "documents:manage" },
}));

jest.mock("../../utils/middleware/validApiKey", () => ({
  validApiKey: (_req, _res, next) => next(),
}));

jest.mock("../../utils/middleware/apiKeyScopes", () => ({
  validUploadWorkspaces: (_req, _res, next) => next(),
}));

jest.mock("../../utils/files/multer", () => ({
  handleAPIFileUpload: (_req, _res, next) => next(),
}));

jest.mock("../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn().mockResolvedValue() },
}));

jest.mock("../../models/eventLogs", () => ({
  EventLogs: { logEvent: jest.fn().mockResolvedValue() },
}));

const { documentEndpoints } = require("../../endpoints/document");
const { apiDocumentEndpoints } = require("../../endpoints/api/document");
const {
  documentsPath,
  isFolderFilePath,
  normalizeFolderFilePath,
  moveDocumentFiles,
} = require("../../utils/files");

function startTestServer() {
  const app = express();
  app.use(bodyParser.text({ type: "text/plain" }));
  app.use(bodyParser.json());
  documentEndpoints(app);
  apiDocumentEndpoints(app);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function postRaw(server, endpoint, rawBody, contentType = "application/json") {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: endpoint,
        method: "POST",
        headers: {
          "Content-Type": contentType,
          "Content-Length": Buffer.byteLength(rawBody),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      }
    );
    req.on("error", reject);
    req.write(rawBody);
    req.end();
  });
}

function postJson(server, endpoint, payload) {
  return postRaw(server, endpoint, JSON.stringify(payload), "application/json");
}

function writeDoc(relPath, content = { title: "doc" }) {
  const fullPath = path.join(documentsPath, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, JSON.stringify(content));
  return fullPath;
}

function ensureFolder(folderName) {
  const dir = path.join(documentsPath, folderName);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("document move-files endpoints", () => {
  let server;

  beforeAll(async () => {
    server = await startTestServer();
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(STORAGE_DIR, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockEmbeddedDocs = [];
    mockEmbeddedError = null;
    jest.restoreAllMocks();
    if (
      !path
        .resolve(documentsPath)
        .startsWith(`${path.resolve(STORAGE_DIR)}${path.sep}`)
    ) {
      throw new Error(
        `Refusing to clean non-temp documentsPath: ${documentsPath}`
      );
    }
    fs.rmSync(documentsPath, { recursive: true, force: true });
    fs.mkdirSync(documentsPath, { recursive: true });
  });

  describe.each(["/document/move-files", "/v1/document/move-files"])(
    "POST %s",
    (endpoint) => {
      it("moves a valid unembedded file into an existing folder", async () => {
        writeDoc("custom-documents/doc.json", { title: "hello" });
        ensureFolder("target");

        const res = await postJson(server, endpoint, {
          files: [
            {
              from: "custom-documents/doc.json",
              to: "target/doc.json",
            },
          ],
        });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, message: null });
        expect(
          fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
        ).toBe(false);
        expect(
          JSON.parse(
            fs.readFileSync(path.join(documentsPath, "target/doc.json"), "utf8")
          )
        ).toEqual({ title: "hello" });
      });

      it("skips embedded files and moves remaining files in a mixed batch", async () => {
        writeDoc("custom-documents/embedded.json", { title: "locked" });
        writeDoc("custom-documents/free.json", { title: "free" });
        ensureFolder("target");
        mockEmbeddedDocs = [{ docpath: "custom-documents/embedded.json" }];

        const res = await postJson(server, endpoint, {
          files: [
            {
              from: "custom-documents/embedded.json",
              to: "target/embedded.json",
            },
            {
              from: "custom-documents/free.json",
              to: "target/free.json",
            },
          ],
        });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          success: true,
          message: "1/2 files not moved. Unembed them from all workspaces.",
        });
        expect(
          fs.existsSync(
            path.join(documentsPath, "custom-documents/embedded.json")
          )
        ).toBe(true);
        expect(
          fs.existsSync(path.join(documentsPath, "target/embedded.json"))
        ).toBe(false);
        expect(
          fs.existsSync(path.join(documentsPath, "target/free.json"))
        ).toBe(true);
      });

      it("treats moving an unembedded file onto its own canonical path as a no-op", async () => {
        writeDoc("custom-documents/doc.json", { title: "same" });

        const res = await postJson(server, endpoint, {
          files: [
            {
              from: "./custom-documents/doc.json",
              to: "custom-documents/doc.json",
            },
          ],
        });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, message: null });
        expect(
          JSON.parse(
            fs.readFileSync(
              path.join(documentsPath, "custom-documents/doc.json"),
              "utf8"
            )
          )
        ).toEqual({ title: "same" });
      });

      it("keeps an embedded file locked when from and to resolve to the same path", async () => {
        writeDoc("custom-documents/embedded.json", { title: "locked" });
        mockEmbeddedDocs = [{ docpath: "custom-documents/embedded.json" }];

        const res = await postJson(server, endpoint, {
          files: [
            {
              from: "custom-documents/embedded.json",
              to: "custom-documents/embedded.json",
            },
          ],
        });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          success: true,
          message: "1/1 files not moved. Unembed them from all workspaces.",
        });
        expect(
          fs.existsSync(
            path.join(documentsPath, "custom-documents/embedded.json")
          )
        ).toBe(true);
      });

      it("returns 200 for an empty files array", async () => {
        const res = await postJson(server, endpoint, { files: [] });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, message: null });
      });

      describe("bug 1: embedded-document lock bypass via non-canonical aliases", () => {
        it.each([
          "./custom-documents/embedded.json",
          "custom-documents//embedded.json",
          "custom-documents/./embedded.json",
          "/custom-documents/embedded.json",
        ])(
          "blocks moving an embedded document addressed as %s",
          async (aliasFrom) => {
            writeDoc("custom-documents/embedded.json", { title: "locked" });
            ensureFolder("target");
            mockEmbeddedDocs = [{ docpath: "custom-documents/embedded.json" }];

            const res = await postJson(server, endpoint, {
              files: [{ from: aliasFrom, to: "target/embedded.json" }],
            });

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
              success: true,
              message: "1/1 files not moved. Unembed them from all workspaces.",
            });
            expect(
              fs.existsSync(
                path.join(documentsPath, "custom-documents/embedded.json")
              )
            ).toBe(true);
            expect(
              fs.existsSync(path.join(documentsPath, "target/embedded.json"))
            ).toBe(false);
          }
        );

        it.each([
          "custom-documents\\embedded.json",
          "./custom-documents/embedded.json",
          "custom-documents//embedded.json",
        ])(
          "blocks moving an embedded document stored with legacy docpath %s",
          async (storedDocpath) => {
            writeDoc("custom-documents/embedded.json", { title: "locked" });
            ensureFolder("target");
            mockEmbeddedDocs = [{ docpath: storedDocpath }];

            const res = await postJson(server, endpoint, {
              files: [
                {
                  from: "custom-documents/embedded.json",
                  to: "target/embedded.json",
                },
              ],
            });

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
              success: true,
              message: "1/1 files not moved. Unembed them from all workspaces.",
            });
            expect(
              fs.existsSync(
                path.join(documentsPath, "custom-documents/embedded.json")
              )
            ).toBe(true);
            expect(
              fs.existsSync(path.join(documentsPath, "target/embedded.json"))
            ).toBe(false);
          }
        );

        it("fails closed with 500 without moving files when embedded DB lookup fails", async () => {
          const consoleSpy = jest
            .spyOn(console, "error")
            .mockImplementation(() => {});
          writeDoc("custom-documents/embedded.json", { title: "locked" });
          ensureFolder("target");
          mockEmbeddedError = new Error("SQLITE_BUSY: database is locked");

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/embedded.json",
                to: "target/embedded.json",
              },
            ],
          });

          expect(res.status).toBe(500);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/embedded.json")
            )
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "target/embedded.json"))
          ).toBe(false);
          consoleSpy.mockRestore();
        });
      });

      describe("bug 2: moving directories and non-regular files", () => {
        it("rejects moving a top-level folder such as custom-documents", async () => {
          writeDoc("custom-documents/doc.json", { title: "keep" });
          ensureFolder("other");

          const res = await postJson(server, endpoint, {
            files: [{ from: "custom-documents", to: "other/moved" }],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
          ).toBe(true);
          expect(fs.existsSync(path.join(documentsPath, "other/moved"))).toBe(
            false
          );
        });

        it("rejects moving a directory located inside a top-level folder", async () => {
          fs.mkdirSync(
            path.join(documentsPath, "custom-documents/nested-dir"),
            { recursive: true }
          );
          ensureFolder("target");

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/nested-dir",
                to: "target/nested-dir",
              },
            ],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/nested-dir")
            )
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "target/nested-dir"))
          ).toBe(false);
        });

        it("rejects moving a symlink source file", async () => {
          const outsideFile = path.join(STORAGE_DIR, "outside.json");
          fs.writeFileSync(outsideFile, JSON.stringify({ secret: true }));
          ensureFolder("custom-documents");
          ensureFolder("target");
          fs.symlinkSync(
            outsideFile,
            path.join(documentsPath, "custom-documents/link.json")
          );

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/link.json",
                to: "target/link.json",
              },
            ],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "target/link.json"))
          ).toBe(false);
        });

        it("rejects moving into or out of a symlinked folder", async () => {
          const outsideDir = path.join(STORAGE_DIR, "outside-dir");
          fs.mkdirSync(outsideDir, { recursive: true });
          fs.writeFileSync(
            path.join(outsideDir, "secret.json"),
            JSON.stringify({ secret: true })
          );
          writeDoc("custom-documents/doc.json", { title: "doc" });
          ensureFolder("target");
          fs.symlinkSync(outsideDir, path.join(documentsPath, "sym-folder"));

          const intoSymlink = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/doc.json",
                to: "sym-folder/doc.json",
              },
            ],
          });

          expect(intoSymlink.status).toBe(400);
          expect(intoSymlink.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
          ).toBe(true);
          expect(fs.existsSync(path.join(outsideDir, "doc.json"))).toBe(false);

          const outOfSymlink = await postJson(server, endpoint, {
            files: [
              {
                from: "sym-folder/secret.json",
                to: "target/secret.json",
              },
            ],
          });

          expect(outOfSymlink.status).toBe(400);
          expect(outOfSymlink.body.success).toBe(false);
          expect(fs.existsSync(path.join(outsideDir, "secret.json"))).toBe(
            true
          );
          expect(
            fs.existsSync(path.join(documentsPath, "target/secret.json"))
          ).toBe(false);
        });

        it("rejects regular files used in source or destination folder positions", async () => {
          writeDoc("custom-documents/doc.json", { title: "doc" });
          fs.writeFileSync(
            path.join(documentsPath, "not-a-folder"),
            "plain-file"
          );
          ensureFolder("target");

          const badDestFolder = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/doc.json",
                to: "not-a-folder/doc.json",
              },
            ],
          });
          expect(badDestFolder.status).toBe(400);
          expect(badDestFolder.body.success).toBe(false);

          const badSrcFolder = await postJson(server, endpoint, {
            files: [
              {
                from: "not-a-folder/doc.json",
                to: "target/doc.json",
              },
            ],
          });
          expect(badSrcFolder.status).toBe(400);
          expect(badSrcFolder.body.success).toBe(false);
        });
      });

      describe("bug 3: POSIX backslash escape and traversal paths", () => {
        it("rejects backslash-separated destination so files cannot escape to documents root", async () => {
          writeDoc("custom-documents/doc.json", { title: "doc" });
          ensureFolder("target");

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/doc.json",
                to: "target\\file.json",
              },
            ],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "target\\file.json"))
          ).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
          ).toBe(true);
        });

        it.each([
          {
            label: "backslash in source",
            from: "custom-documents\\doc.json",
            to: "target/doc.json",
          },
          {
            label: "leading parent traversal in source",
            from: "../custom-documents/doc.json",
            to: "target/doc.json",
          },
          {
            label: "internal parent traversal in destination",
            from: "custom-documents/doc.json",
            to: "target/../other/doc.json",
          },
          {
            label: "nested three-segment destination",
            from: "custom-documents/doc.json",
            to: "target/nested/doc.json",
          },
          {
            label: "trailing slash on source file path",
            from: "custom-documents/doc.json/",
            to: "target/doc.json",
          },
          {
            label: "trailing dot segment on destination",
            from: "custom-documents/doc.json",
            to: "target/doc.json/.",
          },
          {
            label: "Windows trailing dot alias on source",
            from: "custom-documents/doc.json.",
            to: "target/doc.json",
          },
          {
            label: "Windows trailing space on folder segment",
            from: "custom-documents /doc.json",
            to: "target/doc.json",
          },
          {
            label: "NTFS alternate data stream colon in filename",
            from: "custom-documents/doc.json::$DATA",
            to: "target/doc.json",
          },
          {
            label: "overlong filename exceeding 255 UTF-8 bytes",
            from: `custom-documents/${"a".repeat(260)}.json`,
            to: "target/doc.json",
          },
        ])("rejects $label with HTTP 400", async ({ from, to }) => {
          writeDoc("custom-documents/doc.json", { title: "doc" });
          ensureFolder("target");
          ensureFolder("other");

          const res = await postJson(server, endpoint, {
            files: [{ from, to }],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
          ).toBe(true);
        });
      });

      describe("bug 4: overwrite protection, batch collisions, and malformed payloads", () => {
        it("refuses to overwrite an existing file at destination", async () => {
          writeDoc("custom-documents/source.json", { title: "new" });
          writeDoc("target/existing.json", { title: "original" });

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/source.json",
                to: "target/existing.json",
              },
            ],
          });

          expect(res.status).toBe(409);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/source.json")
            )
          ).toBe(true);
          expect(
            JSON.parse(
              fs.readFileSync(
                path.join(documentsPath, "target/existing.json"),
                "utf8"
              )
            )
          ).toEqual({ title: "original" });
        });

        it("refuses to overwrite an existing directory at destination", async () => {
          writeDoc("custom-documents/source.json", { title: "new" });
          fs.mkdirSync(path.join(documentsPath, "target/occupied-dir"), {
            recursive: true,
          });

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/source.json",
                to: "target/occupied-dir",
              },
            ],
          });

          expect(res.status).toBe(409);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/source.json")
            )
          ).toBe(true);
        });

        it("refuses to overwrite an embedded destination docpath even if absent on disk", async () => {
          writeDoc("custom-documents/source.json", { title: "new" });
          ensureFolder("target");
          mockEmbeddedDocs = [{ docpath: "target/embedded-dest.json" }];

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/source.json",
                to: "target/embedded-dest.json",
              },
            ],
          });

          expect(res.status).toBe(409);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/source.json")
            )
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "target/embedded-dest.json"))
          ).toBe(false);
        });

        it("refuses to overwrite a dangling symlink at destination", async () => {
          writeDoc("custom-documents/source.json", { title: "new" });
          ensureFolder("target");
          fs.symlinkSync(
            path.join(STORAGE_DIR, "nonexistent.json"),
            path.join(documentsPath, "target/dangling.json")
          );

          const res = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/source.json",
                to: "target/dangling.json",
              },
            ],
          });

          expect(res.status).toBe(409);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/source.json")
            )
          ).toBe(true);
        });

        it("rejects duplicate source aliases in the same batch without moving anything", async () => {
          writeDoc("custom-documents/a.json", { title: "a" });
          ensureFolder("target");
          ensureFolder("other");

          const res = await postJson(server, endpoint, {
            files: [
              { from: "custom-documents/a.json", to: "target/a.json" },
              { from: "./custom-documents/a.json", to: "other/a.json" },
            ],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/a.json"))
          ).toBe(true);
          expect(fs.existsSync(path.join(documentsPath, "target/a.json"))).toBe(
            false
          );
          expect(fs.existsSync(path.join(documentsPath, "other/a.json"))).toBe(
            false
          );
        });

        it("rejects colliding destinations in the same batch without moving earlier items", async () => {
          writeDoc("custom-documents/a.json", { title: "a" });
          writeDoc("custom-documents/b.json", { title: "b" });
          ensureFolder("target");

          const res = await postJson(server, endpoint, {
            files: [
              { from: "custom-documents/a.json", to: "target/same.json" },
              { from: "custom-documents/b.json", to: "./target/same.json" },
            ],
          });

          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/a.json"))
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/b.json"))
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "target/same.json"))
          ).toBe(false);
        });

        it("does not partially move earlier files when a later file fails pre-flight validation", async () => {
          writeDoc("custom-documents/first.json", { title: "first" });
          writeDoc("custom-documents/second.json", { title: "second" });
          writeDoc("target/occupied.json", { title: "occupied" });

          const res = await postJson(server, endpoint, {
            files: [
              { from: "custom-documents/first.json", to: "target/first.json" },
              {
                from: "custom-documents/second.json",
                to: "target/occupied.json",
              },
            ],
          });

          expect(res.status).toBe(409);
          expect(res.body.success).toBe(false);
          expect(
            fs.existsSync(
              path.join(documentsPath, "custom-documents/first.json")
            )
          ).toBe(true);
          expect(
            fs.existsSync(path.join(documentsPath, "target/first.json"))
          ).toBe(false);
        });

        it.each([
          { label: "missing files field", payload: {} },
          { label: "null files field", payload: { files: null } },
          { label: "string files field", payload: { files: "not-an-array" } },
          { label: "null entry inside files", payload: { files: [null] } },
          { label: "array entry inside files", payload: { files: [[]] } },
          {
            label: "non-string from field",
            payload: { files: [{ from: 123, to: "target/a.json" }] },
          },
          {
            label: "non-string to field",
            payload: {
              files: [{ from: "custom-documents/a.json", to: { bad: true } }],
            },
          },
        ])("returns 400 for $label instead of 500", async ({ payload }) => {
          const res = await postJson(server, endpoint, payload);
          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
        });

        it("returns 400 for malformed JSON sent as text/plain", async () => {
          const res = await postRaw(
            server,
            endpoint,
            "{not-json",
            "text/plain"
          );
          expect(res.status).toBe(400);
          expect(res.body.success).toBe(false);
        });

        it("returns 404 when source file does not exist and 400 when destination folder is missing", async () => {
          ensureFolder("target");
          const missingSource = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/missing.json",
                to: "target/missing.json",
              },
            ],
          });
          expect(missingSource.status).toBe(404);
          expect(missingSource.body.success).toBe(false);

          writeDoc("custom-documents/doc.json", { title: "doc" });
          const missingDestFolder = await postJson(server, endpoint, {
            files: [
              {
                from: "custom-documents/doc.json",
                to: "no-such-folder/doc.json",
              },
            ],
          });
          expect(missingDestFolder.status).toBe(400);
          expect(missingDestFolder.body.success).toBe(false);
          expect(
            fs.existsSync(path.join(documentsPath, "custom-documents/doc.json"))
          ).toBe(true);
        });
      });
    }
  );

  describe("moveDocumentFiles cross-platform, fallback, and rollback guarantees", () => {
    it("enforces case-insensitive and Unicode NFC/NFD embedded locks on case-insensitive filesystems", async () => {
      writeDoc("custom-documents/embedded.json", { title: "locked" });
      writeDoc("custom-documents/caf\u00e9.json", { title: "nfc" });
      ensureFolder("target");
      mockEmbeddedDocs = [
        { docpath: "custom-documents/embedded.json" },
        { docpath: "custom-documents/caf\u00e9.json" },
      ];

      const caseRes = await moveDocumentFiles(
        [
          {
            from: "Custom-Documents/EMBEDDED.json",
            to: "target/embedded.json",
          },
        ],
        documentsPath,
        { caseInsensitive: true }
      );
      expect(caseRes).toEqual({
        status: 200,
        success: true,
        message: "1/1 files not moved. Unembed them from all workspaces.",
      });

      const nfdRes = await moveDocumentFiles(
        [
          {
            from: "custom-documents/cafe\u0301.json",
            to: "target/cafe.json",
          },
        ],
        documentsPath,
        { caseInsensitive: true }
      );
      expect(nfdRes).toEqual({
        status: 200,
        success: true,
        message: "1/1 files not moved. Unembed them from all workspaces.",
      });

      const embeddedDestCaseRes = await moveDocumentFiles(
        [
          {
            from: "custom-documents/free.json",
            to: "Custom-Documents/EMBEDDED.json",
          },
        ],
        documentsPath,
        { caseInsensitive: true }
      );
      // free.json does not exist -> 404; create it and confirm 409 on case-aliased embedded dest
      expect(embeddedDestCaseRes.status).toBe(404);
      writeDoc("custom-documents/free.json", { title: "free" });
      const destLockRes = await moveDocumentFiles(
        [
          {
            from: "custom-documents/free.json",
            to: "Custom-Documents/EMBEDDED.json",
          },
        ],
        documentsPath,
        { caseInsensitive: true }
      );
      expect(destLockRes.status).toBe(409);
      expect(destLockRes.success).toBe(false);
    });

    it("falls back to COPYFILE_EXCL when link throws EPERM/EXDEV and still refuses overwrites or directories", async () => {
      writeDoc("custom-documents/a.json", { title: "a" });
      ensureFolder("target");

      const eperm = Object.assign(new Error("EPERM"), { code: "EPERM" });
      const linkSpy = jest
        .spyOn(fs.promises, "link")
        .mockRejectedValueOnce(eperm);

      const okRes = await moveDocumentFiles(
        [{ from: "custom-documents/a.json", to: "target/a.json" }],
        documentsPath
      );
      expect(okRes).toEqual({ status: 200, success: true, message: null });
      expect(
        fs.existsSync(path.join(documentsPath, "custom-documents/a.json"))
      ).toBe(false);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(documentsPath, "target/a.json"), "utf8")
        )
      ).toEqual({ title: "a" });
      expect(linkSpy).toHaveBeenCalledTimes(1);

      // Simulate concurrent file creation right as link falls back on EPERM -> COPYFILE_EXCL must reject with 409.
      writeDoc("custom-documents/b.json", { title: "b" });
      linkSpy.mockImplementationOnce(async (_src, dest) => {
        fs.writeFileSync(dest, JSON.stringify({ title: "raced" }));
        throw eperm;
      });
      const conflictRes = await moveDocumentFiles(
        [{ from: "custom-documents/b.json", to: "target/b.json" }],
        documentsPath
      );
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.success).toBe(false);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(documentsPath, "target/b.json"), "utf8")
        )
      ).toEqual({ title: "raced" });
      expect(
        fs.existsSync(path.join(documentsPath, "custom-documents/b.json"))
      ).toBe(true);

      // Simulate source swapped to directory between pre-flight and link -> EPERM fallback re-checks lstat and rejects with 400.
      writeDoc("custom-documents/swap.json", { title: "swap" });
      linkSpy.mockImplementationOnce(async (src) => {
        fs.unlinkSync(src);
        fs.mkdirSync(src);
        throw eperm;
      });
      const dirSwapRes = await moveDocumentFiles(
        [{ from: "custom-documents/swap.json", to: "target/swap.json" }],
        documentsPath
      );
      expect(dirSwapRes.status).toBe(400);
      expect(dirSwapRes.success).toBe(false);
      expect(fs.existsSync(path.join(documentsPath, "target/swap.json"))).toBe(
        false
      );
    });

    it("cleans up the new destination link if unlinking the source fails", async () => {
      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      writeDoc("custom-documents/keep.json", { title: "keep" });
      ensureFolder("target");

      const realUnlink = fs.promises.unlink.bind(fs.promises);
      jest
        .spyOn(fs.promises, "unlink")
        .mockImplementationOnce(async () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        })
        .mockImplementation((p) => realUnlink(p));

      const res = await moveDocumentFiles(
        [{ from: "custom-documents/keep.json", to: "target/keep.json" }],
        documentsPath
      );
      expect(res.status).toBe(500);
      expect(res.success).toBe(false);
      expect(
        fs.existsSync(path.join(documentsPath, "custom-documents/keep.json"))
      ).toBe(true);
      expect(fs.existsSync(path.join(documentsPath, "target/keep.json"))).toBe(
        false
      );
      consoleSpy.mockRestore();
    });

    it("rolls back already-moved files when a later item fails with EEXIST mid-batch", async () => {
      writeDoc("custom-documents/first.json", { title: "first" });
      writeDoc("custom-documents/second.json", { title: "second" });
      ensureFolder("target");

      const realLink = fs.promises.link.bind(fs.promises);
      let callCount = 0;
      jest.spyOn(fs.promises, "link").mockImplementation(async (src, dest) => {
        callCount += 1;
        if (callCount === 2) {
          fs.writeFileSync(dest, JSON.stringify({ title: "raced" }));
        }
        return realLink(src, dest);
      });

      const res = await moveDocumentFiles(
        [
          { from: "custom-documents/first.json", to: "target/first.json" },
          { from: "custom-documents/second.json", to: "target/second.json" },
        ],
        documentsPath
      );

      expect(res.status).toBe(409);
      expect(res.success).toBe(false);
      // First file must have been rolled back to its original location.
      expect(
        fs.existsSync(path.join(documentsPath, "custom-documents/first.json"))
      ).toBe(true);
      expect(fs.existsSync(path.join(documentsPath, "target/first.json"))).toBe(
        false
      );
      expect(
        fs.existsSync(path.join(documentsPath, "custom-documents/second.json"))
      ).toBe(true);
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(documentsPath, "target/second.json"),
            "utf8"
          )
        )
      ).toEqual({ title: "raced" });
    });

    it("truncates oversized invalid paths in 400 error messages", async () => {
      const huge = `bad/${"x".repeat(500)}`;
      const res = await moveDocumentFiles(
        [{ from: huge, to: "target/a.json" }],
        documentsPath
      );
      expect(res.status).toBe(400);
      expect(res.message.length).toBeLessThan(260);
    });
  });

  describe("normalizeFolderFilePath and isFolderFilePath", () => {
    it("canonicalizes valid two-segment POSIX paths", () => {
      expect(normalizeFolderFilePath("custom-documents/doc.json")).toBe(
        "custom-documents/doc.json"
      );
      expect(normalizeFolderFilePath("./custom-documents/doc.json")).toBe(
        "custom-documents/doc.json"
      );
      expect(normalizeFolderFilePath("custom-documents//doc.json")).toBe(
        "custom-documents/doc.json"
      );
      expect(normalizeFolderFilePath("custom-documents/./doc.json")).toBe(
        "custom-documents/doc.json"
      );
      expect(normalizeFolderFilePath("/custom-documents/doc.json")).toBe(
        "custom-documents/doc.json"
      );
      expect(normalizeFolderFilePath("custom-documents/.env-123.json")).toBe(
        "custom-documents/.env-123.json"
      );
    });

    it("rejects backslashes, traversal, single segments, colons/ADS, trailing dots/spaces, control chars, and >255-byte segments", () => {
      const invalid = [
        null,
        undefined,
        123,
        {},
        "",
        "   ",
        "custom-documents",
        "custom-documents/",
        "custom-documents/.",
        "custom-documents/..",
        "custom-documents/doc.json/",
        "custom-documents/doc.json/.",
        "custom-documents/doc.json.",
        "custom-documents./doc.json",
        "custom-documents /doc.json",
        "custom-documents/ doc.json",
        ".. /doc.json",
        ". /doc.json",
        "custom-documents/ .",
        "custom-documents/ ..",
        "target\\file.json",
        "custom-documents/sub\\doc.json",
        "../custom-documents/doc.json",
        "custom-documents/../other/doc.json",
        "a/b/c.json",
        "./doc.json",
        "/   /doc.json",
        "C:/doc.json",
        "custom-documents/doc.json::$DATA",
        "custom-documents/a\0b.json",
        "custom-documents/a\nb.json",
        `custom-documents/${"a".repeat(256)}.json`,
      ];
      for (const value of invalid) {
        expect(normalizeFolderFilePath(value)).toBeNull();
        expect(isFolderFilePath(value)).toBe(false);
      }
      expect(isFolderFilePath("custom-documents/doc.json")).toBe(true);
      expect(isFolderFilePath("./custom-documents/doc.json")).toBe(true);
    });
  });

  describe("Document.embeddedDocpaths", () => {
    it("chunks large lookups, matches legacy filename rows, supports caseInsensitive mode, and fails closed on DB error", async () => {
      const prisma = require("../../utils/prisma");
      const { Document: RealDocument } = jest.requireActual(
        "../../models/documents"
      );

      const findManySpy = jest
        .spyOn(prisma.workspace_documents, "findMany")
        .mockResolvedValue([]);

      const many = Array.from(
        { length: 650 },
        (_, i) => `folder/doc-${i}.json`
      );
      await RealDocument.embeddedDocpaths(many);
      // 650 paths -> 2 docpath chunks + 2 filename chunks = 4 queries, all <= 500 vars.
      expect(findManySpy).toHaveBeenCalledTimes(4);
      for (const [arg] of findManySpy.mock.calls) {
        const list = arg.where.docpath?.in || arg.where.filename?.in;
        expect(list.length).toBeLessThanOrEqual(500);
        expect(arg.select).toEqual({ docpath: true });
        expect(arg.distinct).toEqual(["docpath"]);
      }

      findManySpy.mockReset();
      findManySpy.mockResolvedValueOnce([
        { docpath: "custom-documents/embedded.json" },
      ]);
      const ciResults = await RealDocument.embeddedDocpaths(
        ["Custom-Documents/EMBEDDED.json"],
        { caseInsensitive: true }
      );
      expect(ciResults).toEqual(["custom-documents/embedded.json"]);
      expect(findManySpy).toHaveBeenCalledWith({
        select: { docpath: true },
        distinct: ["docpath"],
      });

      findManySpy.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
      await expect(
        RealDocument.embeddedDocpaths(["custom-documents/a.json"])
      ).rejects.toThrow("SQLITE_BUSY");
    });
  });
});
