import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { pickReceiptImage } from "./pickReceiptImage";

type Listener = (event?: unknown) => void;

class FakeEventTarget {
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ type });
    }
  }
}

class FakeInput extends FakeEventTarget {
  type = "";
  accept = "";
  multiple = false;
  style: Record<string, string> = {};
  files: { 0?: File; length: number } | null = { length: 0 };
  private attrs = new Map<string, string>();
  clicked = false;
  removed = false;

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  click() {
    this.clicked = true;
  }

  remove() {
    this.removed = true;
  }
}

type Timer = { id: number; fn: () => void };

function installPickerDom() {
  const inputs: FakeInput[] = [];
  const timers: Timer[] = [];
  let nextTimerId = 1;
  const windowTarget = new FakeEventTarget();
  const documentTarget = new FakeEventTarget();
  const telegramHandlers = new Map<string, Set<() => void>>();

  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    const id = nextTimerId++;
    timers.push({ id, fn });
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    const index = timers.findIndex((timer) => timer.id === id);
    if (index >= 0) timers.splice(index, 1);
  }) as typeof clearTimeout;

  const fakeWindow = Object.assign(windowTarget, {
    Telegram: {
      WebApp: {
        platform: "tdesktop",
        onEvent(event: string, handler: () => void) {
          const set = telegramHandlers.get(event) ?? new Set();
          set.add(handler);
          telegramHandlers.set(event, set);
        },
        offEvent(event: string, handler: () => void) {
          telegramHandlers.get(event)?.delete(handler);
        },
      },
    },
  });

  const fakeDocument = Object.assign(documentTarget, {
    visibilityState: "visible" as DocumentVisibilityState,
    body: {
      appendChild(node: FakeInput) {
        inputs.push(node);
        return node;
      },
    },
    createElement(tag: string) {
      if (tag !== "input") {
        throw new Error(`unexpected element ${tag}`);
      }
      return new FakeInput();
    },
  });

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  (globalThis as { window: unknown }).window = fakeWindow;
  (globalThis as { document: unknown }).document = fakeDocument;

  return {
    inputs,
    flushTimers() {
      const pending = timers.splice(0, timers.length);
      for (const timer of pending) timer.fn();
    },
    dispatchWindow(type: string) {
      fakeWindow.dispatch(type);
    },
    setHidden() {
      fakeDocument.visibilityState = "hidden";
      fakeDocument.dispatch("visibilitychange");
    },
    setVisible() {
      fakeDocument.visibilityState = "visible";
      fakeDocument.dispatch("visibilitychange");
    },
    activateTelegram() {
      for (const handler of telegramHandlers.get("activated") ?? []) handler();
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      (globalThis as { window: unknown }).window = originalWindow;
      (globalThis as { document: unknown }).document = originalDocument;
    },
  };
}

function receiptFile(name = "receipt.jpg") {
  return new File(["img"], name, { type: "image/jpeg" });
}

describe("pickReceiptImage cancel / selection", () => {
  let dom: ReturnType<typeof installPickerDom>;

  beforeEach(() => {
    dom = installPickerDom();
  });

  afterEach(() => {
    dom.restore();
  });

  it("resolves null when the file input fires cancel and window focus never returns", async () => {
    const pending = pickReceiptImage("gallery");
    const input = dom.inputs[0];
    expect(input?.clicked).toBe(true);
    input.dispatch("cancel");
    dom.flushTimers();
    await expect(pending).resolves.toBeNull();
    expect(input.removed).toBe(true);
  });

  it("resolves null when cancel fires an empty change event", async () => {
    const pending = pickReceiptImage("gallery");
    const input = dom.inputs[0];
    input.files = { length: 0 };
    input.dispatch("change");
    await expect(pending).resolves.toBeNull();
  });

  it("resolves the selected file from change", async () => {
    const pending = pickReceiptImage("gallery");
    const input = dom.inputs[0];
    const file = receiptFile();
    input.files = { 0: file, length: 1 };
    input.dispatch("change");
    await expect(pending).resolves.toBe(file);
  });

  it("keeps a file when window focus returns before change populates files", async () => {
    const pending = pickReceiptImage("gallery");
    const input = dom.inputs[0];
    const file = receiptFile();
    dom.dispatchWindow("blur");
    dom.dispatchWindow("focus");
    input.files = { 0: file, length: 1 };
    input.dispatch("change");
    dom.flushTimers();
    await expect(pending).resolves.toBe(file);
  });

  it("resolves null when focus returns after cancel with no file", async () => {
    const pending = pickReceiptImage("gallery");
    dom.dispatchWindow("blur");
    dom.dispatchWindow("focus");
    dom.flushTimers();
    await expect(pending).resolves.toBeNull();
  });

  it("resolves null after visibility returns from a hidden picker", async () => {
    const pending = pickReceiptImage("gallery");
    dom.setHidden();
    dom.setVisible();
    dom.flushTimers();
    await expect(pending).resolves.toBeNull();
  });

  it("resolves null when Telegram reactivates the Mini App after a picker", async () => {
    const pending = pickReceiptImage("gallery");
    dom.activateTelegram();
    dom.flushTimers();
    await expect(pending).resolves.toBeNull();
  });

  it("prefers a selected file if cancel is followed by change", async () => {
    const pending = pickReceiptImage("camera");
    const input = dom.inputs[0];
    const file = receiptFile("camera.jpg");
    input.dispatch("cancel");
    input.files = { 0: file, length: 1 };
    input.dispatch("change");
    dom.flushTimers();
    await expect(pending).resolves.toBe(file);
  });
});
