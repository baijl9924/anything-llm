/* eslint-env jest, node */
process.env.STORAGE_DIR = "test-storage"; // needed for tests to run

const fs = require("fs");
const http = require("http");
const path = require("path");
const { Readable } = require("stream");
const zlib = require("zlib");

jest.mock("../../../utils/constants", () => {
  const fsModule = require("fs");
  const osModule = require("os");
  const pathModule = require("path");
  return {
    ...jest.requireActual("../../../utils/constants"),
    WATCH_DIRECTORY: fsModule.mkdtempSync(
      pathModule.join(osModule.tmpdir(), "anythingllm-dl-")
    ),
  };
});

const { WATCH_DIRECTORY: tempHotdir } = require("../../../utils/constants");
const { downloadURIToFile } = require("../../../utils/downloadURIToFile");
const { isWithin } = require("../../../utils/files");

function makeHeaders(map = {}) {
  const normalized = Object.fromEntries(
    Object.entries(map).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    get: (name) => normalized[name.toLowerCase()] ?? null,
  };
}

function listHotdir() {
  return fs.readdirSync(tempHotdir);
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  for (const entry of listHotdir()) {
    fs.rmSync(path.join(tempHotdir, entry), { force: true });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const entry of listHotdir()) {
    fs.rmSync(path.join(tempHotdir, entry), { force: true });
  }
});

afterAll(() => {
  fs.rmSync(tempHotdir, { recursive: true, force: true });
});

describe("downloadURIToFile", () => {
  it("aborts when headers never arrive within maxTimeout", async () => {
    jest.spyOn(global, "fetch").mockImplementation(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        })
    );

    const result = await downloadURIToFile("https://example.com/hang.pdf", 60);

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "Timeout 60ms reached while downloading file.",
    });
    expect(listHotdir()).toEqual([]);
  });

  it("aborts a stalled body stream after fast 200 headers and leaves no file in hotdir", async () => {
    let streamController;
    let cancelled = false;
    const stalledBody = new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode("partial-pdf-bytes"));
      },
      cancel() {
        cancelled = true;
      },
    });

    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: stalledBody,
    });

    let guardTimer;
    const guardPromise = new Promise((resolve) => {
      guardTimer = setTimeout(() => resolve({ timedOutByGuard: true }), 2_000);
    });

    try {
      const result = await Promise.race([
        downloadURIToFile("https://example.com/stalled.pdf", 80),
        guardPromise,
      ]);

      expect(result.timedOutByGuard).toBeUndefined();
      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "Timeout 80ms reached while downloading file.",
      });
      expect(cancelled).toBe(true);
      expect(listHotdir()).toEqual([]);
    } finally {
      clearTimeout(guardTimer);
      try {
        streamController?.close();
      } catch {}
    }
  });

  it("aborts a real HTTP server that stalls mid-body and cleans up hotdir", async () => {
    const sockets = new Set();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.write("%PDF-1.7 partial");
      // Intentionally never call res.end()
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    let guardTimer;

    try {
      const guardPromise = new Promise((resolve) => {
        guardTimer = setTimeout(
          () => resolve({ timedOutByGuard: true }),
          2_000
        );
      });
      const result = await Promise.race([
        downloadURIToFile(`http://127.0.0.1:${port}/report.pdf`, 100),
        guardPromise,
      ]);

      expect(result.timedOutByGuard).toBeUndefined();
      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "Timeout 100ms reached while downloading file.",
      });
      expect(listHotdir()).toEqual([]);
    } finally {
      clearTimeout(guardTimer);
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each(["1025", "500, 1025"])(
    "rejects an oversized Content-Length (%s) before reading the body or creating a file",
    async (contentLength) => {
      let pulled = false;
      let cancelled = false;
      const body = new ReadableStream(
        {
          pull() {
            pulled = true;
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: makeHeaders({
          "Content-Type": "application/pdf",
          "Content-Length": contentLength,
        }),
        body,
      });

      const result = await downloadURIToFile(
        "https://example.com/huge.pdf",
        5_000,
        1024
      );

      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "File exceeds maximum download size of 1024 bytes.",
      });
      expect(pulled).toBe(false);
      expect(cancelled).toBe(true);
      expect(listHotdir()).toEqual([]);
    }
  );

  it("stops an oversized chunked stream without Content-Length and deletes partial output", async () => {
    const chunk = new Uint8Array(1024).fill(65);
    let sent = 0;
    let cancelled = false;
    const infiniteBody = new ReadableStream({
      pull(controller) {
        if (sent >= 64 * 1024) {
          controller.close();
          return;
        }
        sent += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: infiniteBody,
    });

    const maxBytes = 4096;
    const result = await downloadURIToFile(
      "https://example.com/chunked.pdf",
      5_000,
      maxBytes
    );

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "File exceeds maximum download size of 4096 bytes.",
    });
    expect(sent).toBeLessThanOrEqual(maxBytes + 4 * chunk.length);
    expect(cancelled).toBe(true);
    expect(listHotdir()).toEqual([]);
  });

  it("stops a stream that exceeds maxBytes despite a smaller Content-Length header", async () => {
    const payload = new Uint8Array(2048).fill(66);
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({
        "Content-Type": "application/pdf",
        "Content-Length": "10",
      }),
      body: new Response(payload).body,
    });

    const result = await downloadURIToFile(
      "https://example.com/lying-length.pdf",
      5_000,
      1024
    );

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "File exceeds maximum download size of 1024 bytes.",
    });
    expect(listHotdir()).toEqual([]);
  });

  it("enforces maxBytes on decompressed gzip responses", async () => {
    const compressed = zlib.gzipSync(Buffer.alloc(16 * 1024, 0x41));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Encoding": "gzip",
        "Content-Length": String(compressed.length),
      });
      res.end(compressed);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      const result = await downloadURIToFile(
        `http://127.0.0.1:${port}/bomb.pdf`,
        5_000,
        1024
      );
      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "File exceeds maximum download size of 1024 bytes.",
      });
      expect(listHotdir()).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("allows a download of exactly maxBytes", async () => {
    const payload = Buffer.alloc(1024, 0x41);
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({
        "Content-Type": "application/pdf",
        "Content-Length": "1024",
      }),
      body: new Response(payload).body,
    });

    const result = await downloadURIToFile(
      "https://example.com/exact.pdf",
      5_000,
      1024
    );

    expect(result.success).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.originalFilename).toBe("example.com-exact.pdf");
    expect(isWithin(tempHotdir, result.fileLocation)).toBe(true);
    expect(fs.readFileSync(result.fileLocation)).toEqual(payload);
  });

  it("supports Node Readable response bodies and rejects non-readable bodies without leaking files", async () => {
    jest.spyOn(global, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: Readable.from([Buffer.from("node-stream-body")]),
    });

    const ok = await downloadURIToFile("https://example.com/node.pdf", 5_000);
    expect(ok.success).toBe(true);
    expect(fs.readFileSync(ok.fileLocation, "utf8")).toBe("node-stream-body");
    fs.rmSync(ok.fileLocation, { force: true });

    jest.spyOn(global, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: { notAStream: true },
    });

    const bad = await downloadURIToFile("https://example.com/bad.pdf", 5_000);
    expect(bad).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "Response body is not readable.",
    });
    expect(listHotdir()).toEqual([]);
  });

  it("rejects a null response body (e.g. HTTP 204) without writing a file", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 204,
      statusText: "No Content",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: null,
    });

    const result = await downloadURIToFile("https://example.com/empty.pdf");

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "Response body is empty.",
    });
    expect(listHotdir()).toEqual([]);
  });

  it.each([0, -1, NaN, Infinity, 2_147_483_648, null])(
    "rejects invalid maxTimeout (%p)",
    async (maxTimeout) => {
      const fetchSpy = jest.spyOn(global, "fetch");
      const result = await downloadURIToFile(
        "https://example.com/file.pdf",
        maxTimeout
      );
      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "Invalid download timeout.",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1, NaN, Infinity, null])(
    "rejects invalid maxBytes (%p)",
    async (maxBytes) => {
      const fetchSpy = jest.spyOn(global, "fetch");
      const result = await downloadURIToFile(
        "https://example.com/file.pdf",
        5_000,
        maxBytes
      );
      expect(result).toEqual({
        success: false,
        fileLocation: null,
        originalFilename: null,
        reason: "Invalid maximum download size.",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it("deletes partial files when the response body errors partway", async () => {
    let pullCount = 0;
    const failingBody = new ReadableStream({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode("partial-file-content"));
        } else {
          controller.error(new Error("connection reset"));
        }
      },
    });

    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: failingBody,
    });

    const result = await downloadURIToFile("https://example.com/broken.pdf");

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "connection reset",
    });
    expect(listHotdir()).toEqual([]);
  });

  it("isolates concurrent downloads that share the same URL path", async () => {
    function makeChunkedStream(chunks, delayMs) {
      let index = 0;
      return new ReadableStream({
        async pull(controller) {
          if (index >= chunks.length) {
            controller.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          controller.enqueue(new TextEncoder().encode(chunks[index]));
          index += 1;
        },
      });
    }

    jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      const id = new URL(url).searchParams.get("id");
      const chunks =
        id === "1"
          ? ["payload-1-part-a-", "payload-1-part-b"]
          : ["payload-2-part-a-", "payload-2-part-b"];
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: makeHeaders({ "Content-Type": "application/pdf" }),
        body: makeChunkedStream(chunks, 15),
      };
    });

    const [first, second] = await Promise.all([
      downloadURIToFile("https://example.com/export?id=1"),
      downloadURIToFile("https://example.com/export?id=2"),
    ]);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(first.fileLocation).not.toBe(second.fileLocation);
    expect(isWithin(tempHotdir, first.fileLocation)).toBe(true);
    expect(isWithin(tempHotdir, second.fileLocation)).toBe(true);
    expect(path.extname(first.fileLocation)).toBe(".pdf");
    expect(path.extname(second.fileLocation)).toBe(".pdf");
    expect(first.originalFilename).toBe("example.com-export.pdf");
    expect(second.originalFilename).toBe("example.com-export.pdf");
    expect(fs.readFileSync(first.fileLocation, "utf8")).toBe(
      "payload-1-part-a-payload-1-part-b"
    );
    expect(fs.readFileSync(second.fileLocation, "utf8")).toBe(
      "payload-2-part-a-payload-2-part-b"
    );
  });

  it("keeps prefixed hotdir filenames within 255 bytes for very long URL paths", async () => {
    const longSegment = "a".repeat(300);
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: makeHeaders({ "Content-Type": "application/pdf" }),
      body: new Response("long-url-body").body,
    });

    const result = await downloadURIToFile(
      `https://example.com/${longSegment}.pdf`
    );

    expect(result.success).toBe(true);
    const basename = path.basename(result.fileLocation);
    expect(Buffer.byteLength(basename)).toBeLessThanOrEqual(255);
    expect(basename.endsWith(".pdf")).toBe(true);
    expect(result.originalFilename.endsWith(".pdf")).toBe(true);
    expect(fs.readFileSync(result.fileLocation, "utf8")).toBe("long-url-body");
  });

  it("cancels the response body on non-OK HTTP responses without writing a file", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });

    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: makeHeaders({ "Content-Type": "text/plain" }),
      body,
    });

    const result = await downloadURIToFile("https://example.com/fail.pdf");

    expect(result).toEqual({
      success: false,
      fileLocation: null,
      originalFilename: null,
      reason: "HTTP 500: Internal Server Error",
    });
    expect(cancelled).toBe(true);
    expect(listHotdir()).toEqual([]);
  });
});
