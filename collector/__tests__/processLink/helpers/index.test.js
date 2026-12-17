/* eslint-env jest, node */
process.env.STORAGE_DIR = "test-storage"; // needed for tests to run

jest.mock("../../../processSingleFile", () => ({
  processSingleFile: jest.fn(),
}));
jest.mock("../../../utils/downloadURIToFile", () => ({
  downloadURIToFile: jest.fn(),
}));

const { processSingleFile } = require("../../../processSingleFile");
const { downloadURIToFile } = require("../../../utils/downloadURIToFile");
const { processAsFile } = require("../../../processLink/helpers");

afterEach(() => {
  processSingleFile.mockReset();
  downloadURIToFile.mockReset();
});

describe("processAsFile", () => {
  it("forwards originalFilename from downloadURIToFile to processSingleFile", async () => {
    downloadURIToFile.mockResolvedValue({
      success: true,
      fileLocation: "/tmp/hotdir/a1b2c3d4-example.com-export.pdf",
      originalFilename: "example.com-export.pdf",
      reason: null,
    });
    processSingleFile.mockResolvedValue({
      success: true,
      reason: null,
      documents: [{ title: "example.com-export.pdf", pageContent: "hello" }],
    });

    const result = await processAsFile({
      uri: "https://example.com/export?id=1",
      saveAsDocument: true,
      metadata: { docAuthor: "Ada" },
      options: { ocr: { langList: "eng" } },
    });

    expect(result.success).toBe(true);
    expect(processSingleFile).toHaveBeenCalledWith(
      "a1b2c3d4-example.com-export.pdf",
      {
        ocr: { langList: "eng" },
        parseOnly: false,
        originalFilename: "example.com-export.pdf",
      },
      { docAuthor: "Ada" }
    );
  });

  it("handles null options without throwing and forwards originalFilename", async () => {
    downloadURIToFile.mockResolvedValue({
      success: true,
      fileLocation: "/tmp/hotdir/a1b2c3d4-example.com-export.pdf",
      originalFilename: "example.com-export.pdf",
      reason: null,
    });
    processSingleFile.mockResolvedValue({
      success: true,
      reason: null,
      documents: [{ pageContent: "hello" }],
    });

    const result = await processAsFile({
      uri: "https://example.com/export?id=1",
      saveAsDocument: true,
      options: null,
    });

    expect(result.success).toBe(true);
    expect(processSingleFile).toHaveBeenCalledWith(
      "a1b2c3d4-example.com-export.pdf",
      {
        parseOnly: false,
        originalFilename: "example.com-export.pdf",
      },
      {}
    );
  });

  it("preserves an explicit caller-supplied options.originalFilename", async () => {
    downloadURIToFile.mockResolvedValue({
      success: true,
      fileLocation: "/tmp/hotdir/a1b2c3d4-example.com-export.pdf",
      originalFilename: "example.com-export.pdf",
      reason: null,
    });
    processSingleFile.mockResolvedValue({
      success: true,
      reason: null,
      documents: [{ pageContent: "hello" }],
    });

    await processAsFile({
      uri: "https://example.com/export?id=1",
      saveAsDocument: true,
      options: { originalFilename: "custom-name.pdf" },
    });

    expect(processSingleFile).toHaveBeenCalledWith(
      "a1b2c3d4-example.com-export.pdf",
      {
        parseOnly: false,
        originalFilename: "custom-name.pdf",
      },
      {}
    );
  });
});
