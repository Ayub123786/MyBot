import type { InstanceInfo } from "./store";

export type PersonalKeyProvider =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "openaiCompat"
  | "gemini"
  | "xai"
  | "mistral"
  | "cerebras"
  | "groq"
  | "meta";

export type UserKeysStatus =
  | {
      personal: true;
      owner: string;
      email?: string;
      keys: Record<PersonalKeyProvider, { configured: boolean }>;
      openaiCompatUrl: string;
      instances?: InstanceInfo[];
    }
  | { personal: false };
