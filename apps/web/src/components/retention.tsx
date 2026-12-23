/** Aviso (não bloqueia: a empresa decide) para prazo de guarda menor que o mínimo legal de alguns setores. */
export function ShortRetention({ days }: { days: number[] }) {
  if (!days.some((d) => d > 0 && d < 180)) return null;
  return (
    <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">
      ⚠️ Menos de 6 meses. Alguns setores são obrigados a guardar as gravações de atendimento por um prazo mínimo (operadoras de telecomunicações: 6 meses). Confira a regra do seu setor antes de salvar.
    </p>
  );
}
