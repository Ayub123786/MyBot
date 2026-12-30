import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as store from "@/state/store";
import { NoEngines } from "./NoEngines";

vi.mock("@/components/DesktopCapabilities", () => ({ WindowDragStrip: () => null }));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NoEngines direct API key onboarding", () => {
  it("renders direct API key rows directly on the empty-engine screen with MyBot branding and personal account notice", () => {
    vi.stubGlobal("window", {});
    vi.spyOn(store, "useStore").mockReturnValue({
      state: {
        ...store.initialState,
        userKeys: {
          personal: true,
          owner: "email:bhavyyaa106@gmail.com",
          email: "bhavyyaa106@gmail.com",
          keys: {
            anthropic: { configured: false },
            openai: { configured: false },
            openrouter: { configured: false },
            openaiCompat: { configured: false },
            gemini: { configured: false },
            xai: { configured: false },
            mistral: { configured: false },
            cerebras: { configured: false },
            groq: { configured: false },
            meta: { configured: false },
          },
          openaiCompatUrl: "",
        },
      },
      dispatch: vi.fn(),
      flushBotPatches: vi.fn(),
      refreshInstances: vi.fn(),
      refreshModels: vi.fn(),
    });

    const html = renderToStaticMarkup(createElement(NoEngines));
    expect(html).toContain("Add an AI API key to get started");
    expect(html).toContain("MyBot");
    expect(html).not.toContain("OpenMausBot");
    expect(html).not.toContain("Install a model provider");
    expect(html).not.toContain("Or connect a local CLI installed on this computer");
    expect(html).toContain("bhavyyaa106@gmail.com");
    expect(html).toContain('data-api-key-row="gemini"');
    expect(html).toContain('data-api-key-row="openai"');
    expect(html).toContain('data-api-key-row="anthropic"');
    expect(html).toContain('data-api-key-row="openrouter"');
    expect(html).toContain('data-api-key-row="openaiCompat"');
    expect(html).toContain("OpenAI-compatible base URL");
  });
});
