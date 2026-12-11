import { api } from "./api";
import type { ConsentState } from "./types";

export const getConsent = () => api<ConsentState>("/ai/consent");

export const acceptConsent = (version: number) =>
  api<ConsentState>("/ai/consent", { method: "POST", body: JSON.stringify({ version }) });
