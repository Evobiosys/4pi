// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** Model for the theonething field re-check and the plan split. Unset = no model call, no data sent. */
export const genModelRef = (env: NodeJS.ProcessEnv = process.env): { provider: string; model: string } | undefined => {
  const provider = env.PI_GEN_PROVIDER?.trim(), model = env.PI_GEN_MODEL?.trim();
  return provider && model ? { provider, model } : undefined;
};
