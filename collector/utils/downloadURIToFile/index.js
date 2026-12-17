const { WATCH_DIRECTORY } = require("../constants");
const fs = require("fs");
const path = require("path");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { v4 } = require("uuid");
const { validURL } = require("../url");
const { isWithin, trashFile } = require("../files");
const { filenameFromURL, prefixedHotdirFilename } = require("./utils");
const { default: slugify } = require("slugify");

// Add a custom slugify extension for slashing to handle URLs with paths.
slugify.extend({ "/": "-" });

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

/**
 * Cancel or destroy an unconsumed response body stream so the underlying
 * socket is released promptly on early abort or error.
 * @param {ReadableStream | Readable | null | undefined} body
 */
async function cancelResponseBody(body) {
  if (!body) return;
  if (typeof body.cancel === "function") {
    if (body.locked) return;
    try {
      await body.cancel();
    } catch {}
  } else if (typeof body.destroy === "function") {
    try {
      body.destroy();
    } catch {}
  }
}

/**
 * Check whether any declared Content-Length header value exceeds `maxBytes`.
 * Handles comma-joined duplicate headers returned by the Fetch API.
 * @param {string | null | undefined} rawContentLength
 * @param {number} maxBytes
 * @returns {boolean}
 */
function exceedsDeclaredContentLength(rawContentLength, maxBytes) {
  if (rawContentLength === null || rawContentLength === undefined) return false;
  return String(rawContentLength)
    .split(",")
    .some((part) => {
      const trimmed = part.trim();
      if (!trimmed) return false;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed > maxBytes;
    });
}

/**
 * Create a Transform stream that aborts the pipeline if cumulative bytes
 * exceed `maxBytes`.
 * @param {number} maxBytes
 * @returns {Transform}
 */
function createByteLimitStream(maxBytes) {
  let downloadedBytes = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      if (downloadedBytes > maxBytes) {
        callback(
          new Error(`File exceeds maximum download size of ${maxBytes} bytes.`)
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Download a file to the hotdir
 * @param {string} url - The URL of the file to download
 * @param {number} maxTimeout - The maximum timeout in milliseconds
 * @param {number} maxBytes - The maximum allowed download size in bytes
 * @returns {Promise<{success: boolean, fileLocation: string|null, originalFilename: string|null, reason: string|null}>} - The path to the downloaded file
 */
async function downloadURIToFile(
  url,
  maxTimeout = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  maxBytes = MAX_DOWNLOAD_BYTES
) {
  if (!url || typeof url !== "string" || !validURL(url))
    return {
      success: false,
      reason: "Not a valid URL.",
      fileLocation: null,
      originalFilename: null,
    };

  if (
    typeof maxTimeout !== "number" ||
    !Number.isFinite(maxTimeout) ||
    maxTimeout <= 0 ||
    maxTimeout > MAX_TIMER_MS
  ) {
    return {
      success: false,
      reason: "Invalid download timeout.",
      fileLocation: null,
      originalFilename: null,
    };
  }

  if (
    typeof maxBytes !== "number" ||
    !Number.isFinite(maxBytes) ||
    maxBytes <= 0
  ) {
    return {
      success: false,
      reason: "Invalid maximum download size.",
      fileLocation: null,
      originalFilename: null,
    };
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort(
      new Error(`Timeout ${maxTimeout}ms reached while downloading file.`)
    );
    console.error(
      `Timeout ${maxTimeout}ms reached while downloading file for URL:`,
      url.toString()
    );
  }, maxTimeout);

  let res = null;
  let sourceStream = null;
  let writeStream = null;
  let localFilePath = null;
  let createdFile = false;

  try {
    res = await fetch(url, { signal: abortController.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    if (!res.body) throw new Error("Response body is empty.");

    const isReadableBody =
      typeof res.body.getReader === "function" ||
      typeof res.body.pipe === "function" ||
      typeof res.body[Symbol.asyncIterator] === "function";
    if (!isReadableBody) throw new Error("Response body is not readable.");

    if (
      exceedsDeclaredContentLength(
        res.headers?.get?.("Content-Length"),
        maxBytes
      )
    ) {
      throw new Error(
        `File exceeds maximum download size of ${maxBytes} bytes.`
      );
    }

    if (abortController.signal.aborted) {
      throw (
        abortController.signal.reason ||
        new Error(`Timeout ${maxTimeout}ms reached while downloading file.`)
      );
    }

    // The Content-Type supplies the extension for paths without one
    // (eg: https://arxiv.org/pdf/2307.10265 is served as application/pdf).
    const { parseContentType } = require("../../processLink/helpers");
    const filename = filenameFromURL(
      new URL(url),
      parseContentType(res.headers?.get?.("Content-Type"))
    );
    const hotdirFilename = prefixedHotdirFilename(
      filename,
      `${v4().split("-")[0]}-`
    );
    const candidatePath = path.join(WATCH_DIRECTORY, hotdirFilename);
    if (!isWithin(WATCH_DIRECTORY, candidatePath)) {
      throw new Error("Resolved download path is outside watch directory.");
    }

    sourceStream =
      typeof res.body.getReader === "function"
        ? Readable.fromWeb(res.body)
        : res.body;
    const byteLimiter = createByteLimitStream(maxBytes);
    localFilePath = candidatePath;
    writeStream = fs.createWriteStream(localFilePath, { flags: "wx" });
    writeStream.once("open", () => {
      createdFile = true;
    });

    await pipeline(sourceStream, byteLimiter, writeStream, {
      signal: abortController.signal,
    });

    console.log(`[SUCCESS]: File ${localFilePath} downloaded to hotdir.`);
    return {
      success: true,
      fileLocation: localFilePath,
      originalFilename: filename,
      reason: null,
    };
  } catch (error) {
    clearTimeout(timeout);
    const timedOut =
      error?.name === "AbortError" && abortController.signal.aborted;
    const reason = timedOut
      ? abortController.signal.reason?.message || error.message
      : error?.message || String(error);

    if (sourceStream && typeof sourceStream.destroy === "function") {
      try {
        sourceStream.destroy();
      } catch {}
    }
    await cancelResponseBody(res?.body);
    if (writeStream && !writeStream.closed) {
      writeStream.on("error", () => {});
      const closed = new Promise((resolve) =>
        writeStream.once("close", resolve)
      );
      try {
        writeStream.destroy();
      } catch {}
      await closed;
    }
    if (localFilePath && createdFile) {
      try {
        trashFile(localFilePath);
      } catch {}
    }
    console.error(`Error writing to hotdir: ${reason} for URL: ${url}`);
    return {
      success: false,
      reason,
      fileLocation: null,
      originalFilename: null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  downloadURIToFile,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
};
