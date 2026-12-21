import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReflowableBookView from "../../src/views/ReflowableBookView";

vi.mock("../../src/utils/BrowserUtilities", () => ({
  getHeight: () => 828,
  getWidth: () => 600,
}));

describe("scrolling content resize", () => {
  let notifyResize: () => void;
  let notifyContentChange: (selector?: string, record?: object) => void;
  let resizeTargets: object[];
  let docFonts: EventTarget | undefined;
  let mutationOptions: MutationObserverInit;
  let contentHeight: number;

  beforeEach(() => {
    vi.useFakeTimers();
    contentHeight = 100;
    resizeTargets = [];
    docFonts = undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          notifyResize = callback;
        }
        observe(target: object) {
          resizeTargets.push(target);
        }
        disconnect() {}
      }
    );
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: (records: object[]) => void) {
          // The mutated element matches `selector` when it belongs to a reader overlay.
          notifyContentChange = (selector?: string, record?: object) =>
            callback([
              {
                target: {
                  nodeType: 1,
                  getAttribute: () => "new",
                  closest: (query: string) =>
                    selector && query.includes(selector) ? {} : null,
                },
                ...record,
              },
            ]);
        }
        observe(_target: object, options: MutationObserverInit) {
          mutationOptions = options;
        }
        takeRecords() {
          return [];
        }
        disconnect() {}
      }
    );
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(0), 0)
    );
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    constraints: Record<string, string> = {},
    collapsedBottomMargin = 0
  ) {
    function style() {
      const properties = new Map<string, { value: string; priority: string }>();
      return {
        get cssText() {
          return JSON.stringify([...properties]);
        },
        set cssText(value: string) {
          properties.clear();
          if (value.startsWith("[")) {
            for (const [key, entry] of JSON.parse(value))
              properties.set(key, entry);
          }
        },
        getPropertyValue: (key: string) => properties.get(key)?.value ?? "",
        getPropertyPriority: (key: string) =>
          properties.get(key)?.priority ?? "",
        setProperty: (key: string, value: string, priority = "") =>
          properties.set(key, { value, priority }),
        removeProperty: (key: string) => properties.delete(key),
      };
    }
    const bodyStyle = style();
    const htmlStyle = style();
    htmlStyle.setProperty("--USER__scroll", "readium-scroll-on");
    htmlStyle.setProperty("height", "100vh", "important");
    for (const [key, value] of Object.entries(constraints)) {
      bodyStyle.setProperty(key, value, "important");
    }
    const computedConstraint = (
      key: string,
      source = bodyStyle,
      viewport = parseFloat(
        iframe.style.getPropertyValue("height") || iframe.height
      )
    ) => {
      const value = source.getPropertyValue(key);
      return value.endsWith("vh")
        ? `${(parseFloat(value) / 100) * viewport}px`
        : value || ({ height: "auto", "max-height": "none" }[key] ?? "0px");
    };
    const bodyHeight = () =>
      Math.max(
        Math.min(
          parseFloat(computedConstraint("height")) || contentHeight,
          parseFloat(computedConstraint("max-height")) || Infinity
        ),
        parseFloat(computedConstraint("min-height")) || 0
      );
    const events = new EventTarget();
    const body = {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      style: bodyStyle,
      children: [
        {
          getBoundingClientRect: () => ({ bottom: 40 + contentHeight + 32 }),
        },
      ],
      get scrollHeight() {
        return Math.ceil(Math.max(contentHeight, bodyHeight()) + 32);
      },
      getBoundingClientRect: () => ({ top: 40, height: bodyHeight() + 32 }),
      querySelectorAll: () => [],
    };
    const measurement = { style: style(), remove: vi.fn() };
    const html = {
      style: htmlStyle,
      // A stale root viewport must not prevent the chapter from shrinking.
      offsetHeight: 2000,
      clientHeight: 2000,
      scrollHeight: 2000,
      getBoundingClientRect: () => ({
        top: 0,
        height: bodyHeight() + 112 + collapsedBottomMargin,
      }),
      appendChild: vi.fn(),
    };
    const doc = Object.assign(new EventTarget(), {
      body,
      documentElement: html,
      createElement: () => {
        throw new Error("createElement lacks style in XHTML documents");
      },
      createElementNS: (namespace: string, tag: string) => {
        expect([namespace, tag]).toEqual([
          "http://www.w3.org/1999/xhtml",
          "div",
        ]);
        return measurement;
      },
      querySelector: (selector: string) =>
        selector === "html" ? html : selector === "body" ? body : null,
      fonts: docFonts,
    });
    Object.assign(body, { ownerDocument: doc });
    const iframe = {
      style: style(),
      getBoundingClientRect: () => ({ top: 0 }),
      height: "828px",
      contentDocument: doc,
      contentWindow: {
        document: doc,
        getComputedStyle: (element: object) => ({
          get height() {
            if (element !== measurement) return "auto";
            const value = measurement.style.getPropertyValue("height");
            const viewport = parseFloat(
              iframe.style.getPropertyValue("height") || iframe.height
            );
            const percentage = /^([\d.]+)%$/.exec(value);
            if (percentage) {
              return `${(Number(percentage[1]) * viewport) / 100}px`;
            }
            throw new Error(`Unexpected measurement height: ${value}`);
          },
          getPropertyValue: (key: string) => computedConstraint(key),
          marginBottom: element === body ? "40px" : "0px",
          paddingTop: element === body ? "16px" : "0px",
          paddingBottom: element === body ? "16px" : "0px",
          borderTopWidth: "0px",
          borderBottomWidth: "0px",
          boxSizing: "content-box",
        }),
      },
    } as unknown as HTMLIFrameElement;
    const view = new ReflowableBookView({
      get: vi.fn(),
      set: vi.fn(),
      remove: vi.fn(),
    });
    Object.assign(view, { navigator: { rights: {} }, scrollMode: true });
    view.iframe = iframe;
    view.bindContentResizeObserver(iframe);
    vi.runAllTimers();
    return {
      view,
      iframe,
      body,
      bodyStyle,
      htmlStyle,
    };
  }

  it("fills short chapters and grows and shrinks with expanded details", () => {
    const { iframe, body } = setup();
    expect(iframe.height).toBe("828px");

    contentHeight = 1800.25;
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(iframe.height).toBe("1913px");

    contentHeight = 100;
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(iframe.height).toBe("828px");
  });

  it("resizes after details animations without observing the publication body", () => {
    // Body size depends on the iframe height through vh units and height media queries.
    const { iframe, body } = setup();
    expect(resizeTargets).not.toContain(body);

    contentHeight = 1800;
    body.dispatchEvent(new Event("transitionend"));
    vi.runAllTimers();
    expect(iframe.height).toBe("1912px");
  });

  it("includes nested collapsed margins without retaining a stale root viewport height", () => {
    contentHeight = 1800.25;
    const { iframe, body } = setup({}, 16);
    expect(iframe.height).toBe("1929px");

    contentHeight = 100;
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(iframe.height).toBe("844px");

    contentHeight = 1800.25;
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(iframe.height).toBe("1929px");
  });

  it.each([
    ["height", "100vh", "940px"],
    ["min-height", "120%", "1106px"],
    ["max-height", "400px", "828px"],
  ])(
    "keeps chapter sizing stable with %s: %s",
    (property, value, collapsed) => {
      const { iframe, body } = setup({ [property]: value });
      for (const height of [100, 1800, 100]) {
        contentHeight = height;
        body.dispatchEvent(new Event("transitionend"));
        vi.runAllTimers();
        expect(iframe.height).toBe(height === 1800 ? "1912px" : collapsed);
      }
    }
  );

  it("re-resolves body constraints after toggles and mutations but not plain resizes", () => {
    const { iframe, body, bodyStyle } = setup({ "min-height": "100vh" });
    const measured = vi.spyOn(bodyStyle, "setProperty");
    const measurements = () =>
      measured.mock.calls.filter(([key]) => key === "display").length;

    contentHeight = 1800;
    notifyResize();
    vi.runAllTimers();
    expect(measurements()).toBe(0);
    // Re-measuring unchanged content can flip viewport-dependent publication CSS.
    expect(iframe.height).toBe("940px");

    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(measurements()).toBe(1);

    notifyContentChange();
    vi.runAllTimers();
    expect(measurements()).toBe(2);

    notifyContentChange('[id^="R2_ID_"]');
    notifyContentChange('[role="doc-pagebreak"]');
    // Reader modules rewrite unchanged inline styles, e.g. body position.
    notifyContentChange(undefined, {
      type: "attributes",
      attributeName: "style",
      oldValue: "new",
    });
    vi.runAllTimers();
    expect(measurements()).toBe(2);

    // Showing hidden publication content resizes without re-resolving constraints.
    contentHeight = 2000;
    notifyContentChange(undefined, {
      type: "attributes",
      attributeName: "hidden",
    });
    vi.runAllTimers();
    expect(measurements()).toBe(2);
    expect(iframe.height).toBe("2112px");
    // Publication edits to the body's inline style also change its height.
    Object.assign(body, {
      getAttribute: () => "padding-bottom: 200px",
      closest: () => null,
    });
    contentHeight = 2200;
    notifyContentChange(undefined, {
      type: "attributes",
      attributeName: "style",
      target: body,
      oldValue: "",
    });
    vi.runAllTimers();
    expect(iframe.height).toBe("2312px");
  });

  it("resizes once for each newly loaded font", () => {
    docFonts = Object.assign(new EventTarget(), {
      ready: new Promise(() => {}),
    });
    const { iframe } = setup();
    const font = {};
    const fontsLoaded = (fontfaces: object[]) => {
      const event = Object.assign(new Event("loadingdone"), { fontfaces });
      docFonts!.dispatchEvent(event);
      vi.runAllTimers();
    };

    contentHeight = 1800;
    fontsLoaded([font]);
    expect(iframe.height).toBe("1912px");

    // loadingdone also fires for layouts that load no new fonts.
    contentHeight = 100;
    fontsLoaded([font]);
    fontsLoaded([]);
    expect(iframe.height).toBe("1912px");
  });

  it("resizes after arbitrary publication attribute changes", () => {
    const { iframe } = setup();
    expect(mutationOptions).toMatchObject({
      attributes: true,
      attributeOldValue: true,
    });
    expect(mutationOptions.attributeFilter).toBeUndefined();

    contentHeight = 2600;
    notifyContentChange(undefined, {
      type: "attributes",
      attributeName: "data-expanded",
    });
    vi.runAllTimers();
    expect(iframe.height).toBe("2712px");
  });

  it("ignores literal epub:type page-break marker mutations", () => {
    const { iframe } = setup();

    contentHeight = 1800;
    notifyContentChange('[epub\\:type~="pagebreak"]');
    vi.runAllTimers();
    expect(iframe.height).toBe("828px");
  });

  it("waits for running publication animations before re-resolving constraints", async () => {
    const { iframe, body, bodyStyle } = setup({ "min-height": "100vh" });
    const measured = vi.spyOn(bodyStyle, "setProperty");
    const hidden = () =>
      measured.mock.calls.filter(([key]) => key === "display").length;
    let finish!: () => void;
    const animation = {
      playState: "running",
      effect: { getComputedTiming: () => ({ endTime: 300 }) },
      finished: new Promise<void>((resolve) => (finish = resolve)),
    };
    Object.assign(iframe.contentDocument!, {
      getAnimations: () => [animation],
    });

    contentHeight = 1800;
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    // Hiding the body would cancel the publication's details transition.
    expect(hidden()).toBe(0);
    expect(iframe.height).toBe("1912px");

    animation.playState = "finished";
    finish();
    await vi.runAllTimersAsync();
    expect(hidden()).toBe(1);

    // Paused animations never finish on their own.
    animation.playState = "paused";
    body.dispatchEvent(new Event("toggle"));
    vi.runAllTimers();
    expect(hidden()).toBe(2);
  });

  it("fits fixed-height chapters after images load and content is appended", () => {
    const { iframe } = setup({ height: "400px" });
    contentHeight = 1800;
    const event = new Event("load");
    Object.defineProperty(event, "target", { value: { localName: "img" } });
    iframe.contentDocument!.dispatchEvent(event);
    vi.runAllTimers();
    expect(iframe.height).toBe("1912px");

    contentHeight = 3000;
    notifyContentChange();
    vi.runAllTimers();
    expect(iframe.height).toBe("3112px");

    contentHeight = 100;
    notifyContentChange();
    vi.runAllTimers();
    expect(iframe.height).toBe("828px");
  });

  it("finishes sizing before restoring a saved progression", async () => {
    const { view, iframe } = setup();
    let scrollTop = 0;
    const wrapper = {
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(value: number) {
        scrollTop = Math.min(
          value,
          Math.max(0, parseFloat(iframe.height) - 828)
        );
      },
    };
    vi.stubGlobal("document", { querySelector: () => wrapper });
    vi.stubGlobal("HTMLElement", Object);
    Object.assign(iframe.contentDocument!, {
      scrollingElement: {
        get scrollHeight() {
          return parseFloat(iframe.height);
        },
      },
    });
    contentHeight = 3000;
    notifyContentChange();
    let restored = false;
    const restoration = view.setSize().then(() => {
      view.goToProgression(0.5);
      restored = true;
    });
    await Promise.resolve();
    expect(restored).toBe(false);
    expect(scrollTop).toBe(0);

    await vi.runAllTimersAsync();
    await restoration;

    expect(iframe.height).toBe("3112px");
    expect(scrollTop).toBe(1556);
  });

  it("settles pending sizing and restores publication styles on stop", async () => {
    const { view, iframe, body, bodyStyle, htmlStyle } = setup({
      "min-height": "100vh",
    });
    const sizing = view.setSize();
    view.stop();
    await sizing;

    await view.setSize();
    contentHeight = 1800;
    body.dispatchEvent(new Event("toggle"));
    notifyContentChange();
    vi.runAllTimers();
    expect(iframe.height).toBe("0");
    for (const [style, property] of [
      [bodyStyle, "min-height"],
      [htmlStyle, "height"],
    ] as const) {
      expect(style.getPropertyValue(property)).toBe("100vh");
      expect(style.getPropertyPriority(property)).toBe("important");
    }
  });

  it("restores body CSS and stops scroll sizing when switching to pagination", async () => {
    const { view, iframe, body, bodyStyle } = setup({ "min-height": "100vh" });
    Object.assign(iframe.contentDocument!, { getElementById: () => null });

    await view.setMode(false);
    expect(bodyStyle.getPropertyValue("min-height")).toBe("100vh");
    expect(iframe.height).toBe("788px");

    contentHeight = 1800;
    body.dispatchEvent(new Event("toggle"));
    await vi.runAllTimersAsync();
    expect(iframe.height).toBe("788px");
  });
});
