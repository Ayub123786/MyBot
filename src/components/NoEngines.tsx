import { KeyRound, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { ApiKeyRow, OpenAiCompatUrl } from "@/components/ApiKeys";
import { WindowDragStrip } from "@/components/DesktopCapabilities";
import { EngineGroupLabel } from "@/components/EngineGroupLabel";
import { EngineSetup, installCommandFor } from "@/components/EngineSetup";
import { InstanceProviderMark } from "@/components/ProviderIcons";
import { splitEngineRail } from "@/lib/engine-rail";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { brand } from "../lib/brand";

export function NoEngines() {
  const { state, refreshInstances } = useStore();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const [rechecking, setRechecking] = useState(false);
  const recheck = async () => {
    setRechecking(true);
    try {
      await refreshInstances();
    } finally {
      setRechecking(false);
    }
  };

  if (remoteClient) {
    return (
      <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-app px-6">
        <WindowDragStrip />
        <div className="max-w-[520px] rounded-2xl border border-hairline/40 bg-card p-6 text-center">
          <h1 className="text-[20px] font-semibold text-ink">The host needs an agent engine</h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
            Configure Claude, ACP, or another supported engine in {brand().name} on the host computer, then return here.
          </p>
          <button onClick={() => void recheck()} disabled={rechecking} className="mt-5 rounded-lg bg-raised px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-60">
            {rechecking ? "Checking…" : "Check again"}
          </button>
        </div>
      </main>
    );
  }

  const engines = state.instances
    .filter((i) => i.install)
    .sort((a, b) => {
      const aCmd = installCommandFor(a.install) ? 0 : 1;
      const bCmd = installCommandFor(b.install) ? 0 : 1;
      return aCmd - bCmd;
    });
  const { subscription, custom } = splitEngineRail(engines);
  const card = (instance: (typeof engines)[number]) => (
    <div key={instance.instanceId} className="rounded-xl border border-hairline/40 bg-card p-3.5">
      <div className="flex items-center gap-2 text-[14px] font-medium text-ink">
        <InstanceProviderMark instance={instance} size={16} />
        {instance.displayName}
      </div>
      <EngineSetup
        instance={instance}
        intent={instance.access === "custom" ? "inject" : "cloud"}
        className="mt-0.5"
      />
    </div>
  );

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-app">
      <WindowDragStrip />
      <div className="mx-auto w-full max-w-[600px] px-6 py-10">
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <KeyRound size={16} />
          </div>
          <h1 className="text-[20px] font-semibold text-ink">Add an AI API key to get started</h1>
        </div>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-secondary">
          {brand().name} runs your bots directly on your chosen AI provider. Paste any API key below and your bots come alive right away.
        </p>

        {state.userKeys?.personal ? (
          <div className="mt-4 rounded-xl border border-accent/25 bg-accent/10 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink">
            Personal API keys for <strong>{state.userKeys.email || state.userKeys.owner}</strong> — keys you add here stay strictly private to your login.
          </div>
        ) : null}

        <div className="mt-5 flex flex-col gap-4 rounded-2xl border border-hairline/40 bg-card p-5">
          <ApiKeyRow section="gemini" testProvider="gemini" />
          <ApiKeyRow section="openai" testProvider="openai" />
          <ApiKeyRow section="anthropic" testProvider="anthropic" />
          <ApiKeyRow section="openrouter" testProvider="openrouter" />

          <details className="rounded-xl border border-hairline/40 bg-inset px-4 py-3">
            <summary className="cursor-pointer text-[13px] font-medium text-ink-secondary hover:text-ink">
              More providers (xAI, Groq, Mistral, Cerebras, Meta, OpenAI-compatible)
            </summary>
            <div className="mt-4 flex flex-col gap-4">
              <ApiKeyRow section="xai" testProvider="xai" />
              <ApiKeyRow section="groq" testProvider="groq" />
              <ApiKeyRow section="mistral" testProvider="mistral" />
              <ApiKeyRow section="cerebras" testProvider="cerebras" />
              <ApiKeyRow section="meta" testProvider="meta" />
              <OpenAiCompatUrl />
              <ApiKeyRow section="openaiCompat" testProvider="openaiCompat" />
            </div>
          </details>
        </div>

        {Boolean(window.ogb?.workspaces) && (subscription.length > 0 || custom.length > 0) && (
          <details className="mt-4 rounded-2xl border border-hairline/40 bg-card px-4 py-3">
            <summary className="cursor-pointer text-[13px] font-medium text-ink-secondary hover:text-ink">
              Or connect a local CLI installed on this computer
            </summary>
            <div className="mt-3 flex flex-col gap-2.5">
              {subscription.length > 0 && <EngineGroupLabel className="px-1">{t("engines.cloud")}</EngineGroupLabel>}
              {subscription.map(card)}
              {custom.length > 0 && <EngineGroupLabel className="px-1 pt-1">{t("engines.local")}</EngineGroupLabel>}
              {custom.map(card)}
            </div>
          </details>
        )}

        <button
          onClick={recheck}
          disabled={rechecking}
          className="mt-6 flex items-center gap-2 rounded-lg bg-raised px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-60"
        >
          {rechecking ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {rechecking ? t("common.checking") : t("common.checkAgain")}
        </button>
      </div>
    </main>
  );
}
