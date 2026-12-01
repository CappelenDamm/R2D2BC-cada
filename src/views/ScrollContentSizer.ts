/*
 * Copyright 2018-2020 DITA (AM Consulting LLC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Developed on behalf of: DITA
 * Licensed to: Bokbasen AS and CAST under one or more contributor license agreements.
 */

import debounce from "debounce";

interface SavedHeightStyle {
  style: CSSStyleDeclaration;
  property: string;
  value: string;
  priority: string;
}

interface BodyHeightConstraint extends SavedHeightStyle {
  applied: string | undefined;
}

interface ContentHeightViewport {
  height: number;
  width: number;
  styles: string;
}

// Overlay modules redraw their containers and temporarily fill page-break
// markers after every layout change; re-measuring for those only forces reflows.
const READER_OWNED =
  '[id^="R2_ID_"], [role="doc-pagebreak"], [*|type~="pagebreak"]';

function saveStyle(
  style: CSSStyleDeclaration,
  property: string
): SavedHeightStyle {
  return {
    style,
    property,
    value: style.getPropertyValue(property),
    priority: style.getPropertyPriority(property),
  };
}

function restoreHeightStyle({
  style,
  property,
  value,
  priority,
}: SavedHeightStyle): void {
  if (value) {
    style.setProperty(property, value, priority);
  } else {
    style.removeProperty(property);
  }
}

/** Fork-specific scroll sizing, independent of book navigation and overlays. */
export default class ScrollContentSizer {
  private binding: ContentBinding | undefined;
  private waiters = new Set<() => void>();

  constructor(private readonly getViewportHeight: () => number) {}

  whenSized(): Promise<void> {
    if (!this.binding) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.add(resolve));
  }

  /** Removes resize listeners and restores publication styles. */
  unbind(): void {
    this.binding?.dispose();
    this.binding = undefined;
    this.finishResize();
  }

  bind(iframe: HTMLIFrameElement | undefined): void {
    const body = iframe?.contentDocument?.body;
    if (!iframe || !body || !iframe.contentWindow) return;

    // Do not re-bind if the same body is already being observed.
    if (this.binding?.body === body) {
      this.binding.scheduleResize();
      return;
    }

    this.unbind();
    this.binding = new ContentBinding(iframe, this.getViewportHeight, () =>
      this.finishResize()
    );
  }

  private finishResize(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
}

/** Sizes one bound chapter document to its content. */
class ContentBinding {
  readonly body: HTMLElement;
  private readonly doc: Document;
  private readonly savedStyles: SavedHeightStyle[] = [];
  private readonly bodyConstraints: BodyHeightConstraint[];
  private readonly resizeObserver: ResizeObserver;
  private readonly mutationObserver: MutationObserver;
  private readonly listeners: Array<
    [EventTarget, string, (event: Event) => void]
  >;
  private readonly debouncedResize = debounce(
    () => requestAnimationFrame(() => this.resize()),
    20
  );
  private disposed = false;
  private declared: string[] | undefined;
  private constraintViewport: ContentHeightViewport | undefined;
  private contentChanged = true;
  private constraintsStale = false;
  private readonly loadedFonts = new Set<FontFace>();

  constructor(
    private readonly iframe: HTMLIFrameElement,
    private readonly getViewportHeight: () => number,
    private readonly onSized: () => void
  ) {
    this.doc = iframe.contentDocument!;
    this.body = this.doc.body;
    this.bodyConstraints = this.prepareContentHeightStyles();

    // Content changes are signalled by events rather than by observing body size:
    // the iframe height is the publication's viewport, so vh units and height
    // media queries would otherwise resize the body after every height change.
    this.listeners = [
      [this.doc, "load", this.refreshOnLoad],
      [this.body, "toggle", this.refreshConstraints],
      [this.body, "transitionend", this.contentResize],
      [this.body, "transitioncancel", this.contentResize],
      [this.body, "animationend", this.contentResize],
      [this.body, "animationcancel", this.contentResize],
    ];
    if (this.doc.fonts) {
      this.listeners.push([
        this.doc.fonts,
        "loadingdone",
        this.refreshOnFontLoad,
      ]);
    }
    for (const [target, type, listener] of this.listeners) {
      target.addEventListener(type, listener, { capture: true });
    }
    void this.doc.fonts?.ready.then(this.contentResize);

    this.mutationObserver = new MutationObserver((records) => {
      const changes = records.filter(
        ({ type, target, attributeName, oldValue }) => {
          const element = (
            target.nodeType === 1 ? target : target.parentElement
          ) as Element | null;
          if (
            type === "attributes" &&
            element?.getAttribute(attributeName!) === oldValue
          )
            return false;
          return !element?.closest(READER_OWNED);
        }
      );
      if (changes.some(({ type }) => type !== "attributes")) {
        this.refreshConstraints();
      } else if (changes.length) {
        // Showing or hiding content changes its height; reader classes such as
        // media overlay highlights change often, so skip re-resolving constraints.
        this.contentResize();
      }
    });
    this.mutationObserver.observe(this.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ["hidden", "class", "style", "width", "height"],
      attributeOldValue: true,
    });
    this.resizeObserver = new ResizeObserver(this.scheduleResize);
    if (iframe.parentElement) this.resizeObserver.observe(iframe.parentElement);
    this.scheduleResize();
  }

  // debounce throws when called with differing `this` (observer, sizer, undefined).
  readonly scheduleResize = () => this.debouncedResize();

  private readonly contentResize = () => {
    this.contentChanged = true;
    this.scheduleResize();
  };

  // Content changes can flip selectors like body:has(details[open]); the
  // observers skip the helper's own style writes, so these are publication changes.
  private readonly refreshConstraints = () => {
    this.constraintsStale = true;
    this.contentResize();
  };

  // Late font loads (e.g. fonts only used inside opened details) change text height;
  // loadingdone also fires without new faces, which must not trigger a re-measure.
  private readonly refreshOnFontLoad = (event: Event) => {
    const fonts = (event as FontFaceSetLoadEvent).fontfaces ?? [];
    const newFonts = fonts.filter((font) => !this.loadedFonts.has(font));
    if (!newFonts.length) return;
    for (const font of newFonts) this.loadedFonts.add(font);
    this.contentResize();
  };

  private readonly refreshOnLoad = (event: Event) => {
    const target = event.target as Element | null;
    if (
      !target?.localName ||
      target.localName === "link" ||
      target.localName === "style"
    ) {
      this.constraintsStale = true;
    }
    this.contentResize();
  };

  dispose(): void {
    this.disposed = true;
    this.debouncedResize.clear();
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    for (const [target, type, listener] of this.listeners) {
      target.removeEventListener(type, listener, { capture: true });
    }
    for (const savedStyle of this.savedStyles) restoreHeightStyle(savedStyle);
  }

  private resize(): void {
    if (this.disposed) return;
    const minHeight = this.getViewportHeight();
    const viewport: ContentHeightViewport = {
      height: minHeight,
      width: this.iframe.clientWidth,
      styles: this.doc.documentElement.style.cssText,
    };
    const constraintsOutdated =
      !this.declared ||
      this.constraintsStale ||
      this.constraintViewport?.height !== viewport.height ||
      this.constraintViewport?.width !== viewport.width ||
      this.constraintViewport?.styles !== viewport.styles;
    // Re-measuring unchanged content can flip viewport-dependent publication CSS.
    if (!constraintsOutdated && !this.contentChanged) {
      this.onSized();
      return;
    }
    this.contentChanged = false;

    if (constraintsOutdated && !this.waitForAnimations()) {
      const scrollContainer = this.iframe.parentElement;
      const top = scrollContainer?.scrollTop;
      const left = scrollContainer?.scrollLeft;
      this.declared = this.resolveBodyHeightConstraints(viewport);
      this.constraintViewport = viewport;
      this.constraintsStale = false;
      if (this.declared) this.updateContentHeight(minHeight, this.declared);
      if (scrollContainer) {
        scrollContainer.scrollTop = top!;
        scrollContainer.scrollLeft = left!;
      }
    } else if (this.declared) {
      this.updateContentHeight(minHeight, this.declared);
    }
    // Discard the sizer's own body style writes; later publication edits still count.
    this.mutationObserver.takeRecords();
    if (this.declared) this.onSized();
  }

  /** Defers resolving constraints while finite publication animations run. */
  private waitForAnimations(): boolean {
    // Without previous constraints there is nothing to size with in the meantime.
    if (!this.declared) return false;
    const animations = (this.doc.getAnimations?.() ?? []).filter(
      // Paused animations never finish on their own.
      (animation) =>
        animation.playState === "running" &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime)
    );
    if (!animations.length) return false;
    // Resolving constraints hides the body, which cancels publication
    // transitions such as details animations.
    void Promise.allSettled(
      animations.map((animation) => animation.finished)
    ).then(this.contentResize);
    return true;
  }

  /** Saves publication height styles and makes the root intrinsically sized. */
  private prepareContentHeightStyles(): BodyHeightConstraint[] {
    // Keep the root intrinsic without suppressing the publication's body styles.
    const rootStyle = this.doc.documentElement.style;
    for (const [property, value] of [
      ["height", "auto"],
      ["min-height", "0"],
      ["max-height", "none"],
    ]) {
      this.savedStyles.push(saveStyle(rootStyle, property));
      rootStyle.setProperty(property, value, "important");
    }

    const bodyConstraints: BodyHeightConstraint[] = [
      "height",
      "min-height",
      "max-height",
    ].map((property) => ({
      ...saveStyle(this.body.style, property),
      applied: undefined,
    }));
    this.savedStyles.push(...bodyConstraints);
    return bodyConstraints;
  }

  /** Resolves body constraints against the reader viewport before content sizing. */
  private resolveBodyHeightConstraints(
    viewport: ContentHeightViewport
  ): string[] | undefined {
    const { iframe, bodyConstraints } = this;
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc?.body || !win) return;

    for (const constraint of bodyConstraints) {
      if (constraint.applied === undefined) continue;
      restoreHeightStyle(constraint);
      constraint.applied = undefined;
    }
    const temporaryStyles = [
      saveStyle(iframe.style, "height"),
      saveStyle(doc.documentElement.style, "height"),
      saveStyle(doc.body.style, "display"),
    ];
    let declared: string[];
    // Measure before painting, then restore the live chapter's styles.
    // Hiding the body distinguishes declared auto from its used pixel height.
    try {
      iframe.style.setProperty("height", viewport.height + "px", "important");
      doc.documentElement.style.setProperty(
        "height",
        viewport.height + "px",
        "important"
      );
      doc.body.style.setProperty("display", "none", "important");
      // Update the outer layout before resolving the iframe's viewport units.
      iframe.getBoundingClientRect();
      declared = bodyConstraints.map(({ property }) =>
        win.getComputedStyle(doc.body).getPropertyValue(property)
      );
      if (declared.some((value) => value.includes("%"))) {
        // createElement yields a style-less null-namespace element in XHTML documents.
        const measurement = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div"
        ) as HTMLElement;
        measurement.style.cssText =
          "all:initial!important;display:block!important;position:fixed!important;box-sizing:content-box!important;min-height:0!important;max-height:none!important;padding:0!important;border:0!important;";
        doc.documentElement.appendChild(measurement);
        try {
          for (const [index, value] of declared.entries()) {
            if (!value.includes("%")) continue;
            measurement.style.setProperty("height", value, "important");
            declared[index] = win.getComputedStyle(measurement).height;
          }
        } finally {
          measurement.remove();
        }
      }
    } finally {
      for (const savedStyle of temporaryStyles) {
        restoreHeightStyle(savedStyle);
      }
      iframe.getBoundingClientRect();
    }
    const unconstrained = ["auto", "0px", "none"];
    for (const [index, constraint] of bodyConstraints.entries()) {
      // Matching samples cannot detect viewport units hidden by min/max/clamp.
      if (declared[index] !== unconstrained[index]) {
        constraint.applied = declared[index];
        constraint.style.setProperty(
          constraint.property,
          constraint.applied,
          "important"
        );
      }
    }
    return declared;
  }

  /** Fills unconstrained short content and fits the iframe to rendered content. */
  private updateContentHeight(minHeight: number, declared: string[]): void {
    const { iframe, bodyConstraints } = this;
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc?.body || !win) return;
    const body = doc.body;
    const bodyStyle = win.getComputedStyle(body);
    const htmlStyle = win.getComputedStyle(doc.documentElement);
    const pixels = (value: string) => parseFloat(value) || 0;
    const bodyBorders =
      pixels(bodyStyle.borderTopWidth) + pixels(bodyStyle.borderBottomWidth);

    const rootRect = doc.documentElement.getBoundingClientRect();
    const rootTop = rootRect.top;
    const availableMinimum = Math.max(
      0,
      minHeight -
        (body.getBoundingClientRect().top - rootTop) -
        pixels(bodyStyle.marginBottom) -
        pixels(htmlStyle.paddingBottom) -
        pixels(htmlStyle.borderBottomWidth) -
        (bodyStyle.boxSizing === "border-box"
          ? 0
          : pixels(bodyStyle.paddingTop) +
            pixels(bodyStyle.paddingBottom) +
            bodyBorders)
    );
    if (
      declared[0] === "auto" &&
      pixels(declared[1]) === 0 &&
      declared[2] === "none" &&
      bodyConstraints[1].applied !== availableMinimum + "px"
    ) {
      bodyConstraints[1].applied = availableMinimum + "px";
      body.style.setProperty(
        "min-height",
        bodyConstraints[1].applied,
        "important"
      );
    }
    const bodyRect = body.getBoundingClientRect();
    let bottom =
      bodyRect.top +
      Math.max(bodyRect.height, body.scrollHeight + bodyBorders) +
      pixels(bodyStyle.marginBottom);

    // Child margins can collapse through the body. Use rendered margin
    // boxes rather than root viewport heights, which prevent shrinking.
    for (const child of Array.from(body.children)) {
      const style = win.getComputedStyle(child);
      if (
        style.display === "none" ||
        style.position === "fixed" ||
        style.position === "absolute"
      ) {
        continue;
      }
      bottom = Math.max(
        bottom,
        child.getBoundingClientRect().bottom + pixels(style.marginBottom)
      );
    }

    // The root is explicitly intrinsic; its border box also includes nested
    // margins collapsed through the body, unlike the body's own border box.
    const height = Math.ceil(
      Math.max(
        doc.documentElement.getBoundingClientRect().height,
        bottom -
          rootTop +
          pixels(htmlStyle.paddingBottom) +
          pixels(htmlStyle.borderBottomWidth)
      )
    );

    const nextHeight = Math.max(minHeight, height) + "px";
    if (height && iframe.height !== nextHeight) {
      iframe.height = nextHeight;
    }
  }
}
