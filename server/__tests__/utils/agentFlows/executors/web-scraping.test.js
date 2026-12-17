/* eslint-env jest */
jest.mock("../../../../utils/agents/aibitat/providers/ai-provider", () => ({
  contextLimit: jest.fn(() => 1000),
}));
jest.mock("../../../../utils/EncryptionManager", () => ({
  EncryptionManager: jest.fn().mockImplementation(() => ({
    xPayload: "mock-xpayload",
  })),
}));

const executeWebScraping = require("../../../../utils/agentFlows/executors/web-scraping");
const { CollectorApi } = require("../../../../utils/collectorApi");
const { TokenManager } = require("../../../../utils/helpers/tiktoken");
const summarizeUtils = require("../../../../utils/agents/aibitat/utils/summarize");

describe("CollectorApi: getLinkContent", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function createCollector() {
    const collector = new CollectorApi();
    collector.comkey = {
      sign: jest.fn(() => "mock-sig"),
      encrypt: jest.fn(() => "mock-enc"),
    };
    jest.spyOn(collector, "log").mockImplementation(() => {});
    return collector;
  }

  it("forwards abort signal to fetch and rethrows abort reason", async () => {
    const abortController = new AbortController();
    const abortError = new DOMException("Aborted", "AbortError");
    global.fetch = jest.fn((_url, init) => {
      abortController.abort(abortError);
      return Promise.reject(init.signal?.reason || abortError);
    });

    const collector = createCollector();
    await expect(
      collector.getLinkContent("https://example.com", "text", {
        signal: abortController.signal,
      })
    ).rejects.toBe(abortError);

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/util/get-link"),
      expect.objectContaining({
        method: "POST",
        signal: abortController.signal,
      })
    );
  });

  it("rejects with signal reason without calling fetch when already aborted", async () => {
    const abortController = new AbortController();
    abortController.abort();
    global.fetch = jest.fn();

    const collector = createCollector();
    await expect(
      collector.getLinkContent("https://example.com", "text", {
        signal: abortController.signal,
      })
    ).rejects.toBe(abortController.signal.reason);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("throws signal.reason when abort races with res.json() or non-ok rejection", async () => {
    const controller1 = new AbortController();
    const reason1 = new DOMException("Aborted during json", "AbortError");
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        controller1.abort(reason1);
        return { success: true, content: "late" };
      },
    });
    await expect(
      createCollector().getLinkContent("https://example.com", "text", {
        signal: controller1.signal,
      })
    ).rejects.toBe(reason1);

    const controller2 = new AbortController();
    const reason2 = new DOMException("Aborted on non-ok", "AbortError");
    global.fetch = jest.fn().mockImplementation(async () => {
      controller2.abort(reason2);
      return { ok: false, json: async () => ({}) };
    });
    await expect(
      createCollector().getLinkContent("https://example.com", "text", {
        signal: controller2.signal,
      })
    ).rejects.toBe(reason2);
  });

  it("omits signal on legacy 2-arg call and returns failure object on non-abort error", async () => {
    const abortController = new AbortController();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, content: "ok" }),
    });
    await createCollector().getLinkContent("https://example.com", "html");
    expect("signal" in global.fetch.mock.calls[0][1]).toBe(false);

    global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const collector = createCollector();
    const result = await collector.getLinkContent(
      "https://example.com",
      "text",
      {
        signal: abortController.signal,
      }
    );
    expect(result).toEqual({ success: false, content: null });
    expect(collector.log).toHaveBeenCalledWith("ECONNREFUSED");
  });
});

describe("executeWebScraping", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createContext(overrides = {}) {
    return {
      introspect: jest.fn(),
      logger: jest.fn(),
      aibitat: {
        defaultProvider: { provider: "openai", model: "gpt-4o" },
        abortController: new AbortController(),
      },
      ...overrides,
    };
  }

  describe("abort handling", () => {
    it("forwards aibitat abort signal and works without aibitat when summarization is disabled", async () => {
      const context = createContext();
      const getLinkSpy = jest
        .spyOn(CollectorApi.prototype, "getLinkContent")
        .mockResolvedValue({ success: true, content: "Hello world" });

      const result = await executeWebScraping(
        {
          url: "https://example.com",
          captureAs: "text",
          enableSummarization: false,
        },
        context
      );
      expect(result).toBe("Hello world");
      expect(getLinkSpy).toHaveBeenCalledWith("https://example.com", "text", {
        signal: context.aibitat.abortController.signal,
      });

      const noAibitat = await executeWebScraping(
        {
          url: "https://example.com",
          captureAs: "text",
          enableSummarization: false,
        },
        { introspect: jest.fn(), logger: jest.fn() }
      );
      expect(noAibitat).toBe("Hello world");
    });

    it("aborts immediately before scraping when signal is already aborted", async () => {
      const context = createContext();
      context.aibitat.abortController.abort();
      const getLinkSpy = jest.spyOn(CollectorApi.prototype, "getLinkContent");

      await expect(
        executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "text",
            enableSummarization: false,
          },
          context
        )
      ).rejects.toBe(context.aibitat.abortController.signal.reason);
      expect(getLinkSpy).not.toHaveBeenCalled();
    });

    it("throws signal reason when aborted during getLinkContent even if it resolves", async () => {
      const context = createContext();
      const abortReason = new DOMException(
        "Aborted during scrape",
        "AbortError"
      );
      jest
        .spyOn(CollectorApi.prototype, "getLinkContent")
        .mockImplementation(async () => {
          context.aibitat.abortController.abort(abortReason);
          return { success: true, content: "<div id='main'>hi</div>" };
        });

      await expect(
        executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "querySelector",
            querySelector: "#main",
            enableSummarization: false,
          },
          context
        )
      ).rejects.toBe(abortReason);
    });

    it("throws signal reason when aborted during summarizeContent instead of returning empty string", async () => {
      const context = createContext();
      const abortReason = new DOMException(
        "Aborted during summary",
        "AbortError"
      );
      jest
        .spyOn(CollectorApi.prototype, "getLinkContent")
        .mockResolvedValue({ success: true, content: "very long content" });
      jest
        .spyOn(TokenManager.prototype, "countFromString")
        .mockReturnValue(10000);
      jest
        .spyOn(summarizeUtils, "summarizeContent")
        .mockImplementation(async () => {
          context.aibitat.abortController.abort(abortReason);
          return "";
        });

      await expect(
        executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "text",
            enableSummarization: true,
          },
          context
        )
      ).rejects.toBe(abortReason);
      expect(context.introspect).not.toHaveBeenCalledWith(
        "Successfully summarized content"
      );
    });
  });

  describe("querySelector handling", () => {
    it.each([
      [
        "failed scrape with selector",
        { success: false, content: null },
        "#main",
      ],
      [
        "failed scrape with empty selector",
        { success: false, content: null },
        "",
      ],
      [
        "non-string content on success",
        { success: true, content: null },
        "#main",
      ],
      ["falsy collector response", false, "#main"],
      [
        "invalid CSS selector",
        { success: true, content: "<div>ok</div>" },
        "div[unclosed",
      ],
      [
        "no matching elements",
        { success: true, content: "<div>ok</div>" },
        ".missing",
      ],
    ])(
      "fails cleanly without crashing cheerio on %s",
      async (_label, mockRes, selector) => {
        const context = createContext();
        jest
          .spyOn(CollectorApi.prototype, "getLinkContent")
          .mockResolvedValue(mockRes);

        await expect(
          executeWebScraping(
            {
              url: "https://example.com",
              captureAs: "querySelector",
              querySelector: selector,
              enableSummarization: false,
            },
            context
          )
        ).rejects.toThrow("URL could not be scraped and no content was found.");
      }
    );

    it("extracts single, multiple, and whitespace-selector full HTML cleanly", async () => {
      const html =
        '<html><body><div id="main"><p>A</p><p>B</p></div></body></html>';
      jest
        .spyOn(CollectorApi.prototype, "getLinkContent")
        .mockResolvedValue({ success: true, content: html });

      expect(
        await executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "querySelector",
            querySelector: "#main",
            enableSummarization: false,
          },
          createContext()
        )
      ).toBe("<p>A</p><p>B</p>");

      expect(
        await executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "querySelector",
            querySelector: "p",
            enableSummarization: false,
          },
          createContext()
        )
      ).toBe("A\nB");

      expect(
        await executeWebScraping(
          {
            url: "https://example.com",
            captureAs: "querySelector",
            querySelector: "   ",
            enableSummarization: false,
          },
          createContext()
        )
      ).toBe(html);
    });
  });
});
