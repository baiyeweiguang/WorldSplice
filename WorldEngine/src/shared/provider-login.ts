import type { ModelRuntime } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";

type Interaction = Parameters<ModelRuntime["login"]>[2];
export type Method = Parameters<ModelRuntime["login"]>[1];
export type Notice = Parameters<Interaction["notify"]>[0];
export type Prompt = Parameters<Interaction["prompt"]>[0];
export interface Provider {
  id: string;
  name: string;
  configured: boolean;
  methods: { type: Method; label: string; interactive: boolean }[];
}
export type Step =
  | { phase: "loading" }
  | { phase: "providers"; providers: Provider[] }
  | { phase: "waiting"; prompt?: Prompt & { seq: number }; notices: Notice[] }
  | { phase: "saved" }
  | { phase: "done"; warning?: string }
  | { phase: "error"; message: string };

export type Action =
  | { action: "start"; provider: string; method: Method }
  | { action: "answer"; seq: number; value: string };
export type LoginRequest =
  | { action: "open" }
  | ((Action | { action: "poll" | "cancel" }) & { token: string });
export type Snapshot = { token: string; step: Step };
