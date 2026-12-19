import type { QueueSettings, TenantSettings } from '../entities/tenant.entity.js';

export const DEMAND_MESSAGE = 'Estamos com alta demanda no momento e há {{fila}} pessoa(s) na sua frente. Seu atendimento pode demorar mais que o normal. Pode continuar por aqui: respondemos assim que possível.';

export function queueOf(s?: TenantSettings): QueueSettings {
  const q = s?.queue;
  const d = q?.highDemand;
  return {
    pullMode: q?.pullMode === 'off' ? 'off' : 'block',
    pullExtra: Math.min(Math.max(Math.floor(q?.pullExtra ?? 0), 0), 50),
    supervisorsExempt: q?.supervisorsExempt ?? true,
    highDemand: { enabled: d?.enabled ?? false, queueAbove: Math.min(Math.max(Math.floor(d?.queueAbove ?? 10), 1), 10000), message: d?.message?.trim() || DEMAND_MESSAGE },
  };
}
