import { getAccessToken } from './googleAuth';
import type { SetupConfig } from './googleSetup';

export interface ServiceRuntime {
  getAccessToken: () => Promise<string | null>;
  loadConfig: () => SetupConfig | null;
  journalIdentity: () => { utilisateur: string; appareil: string };
  verifyEnvironmentAccess: (spreadsheetId: string) => Promise<void>;
}

let runtime: ServiceRuntime | undefined;

export function setServiceRuntime(value: ServiceRuntime | undefined): void {
  runtime = value;
}

export function getServiceRuntime(): ServiceRuntime | undefined {
  return runtime;
}

export async function getServiceAccessToken(): Promise<string | null> {
  return runtime ? runtime.getAccessToken() : getAccessToken();
}
