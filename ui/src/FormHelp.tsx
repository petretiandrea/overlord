export const lifecycleHelp = [
  {
    value: "per_execution",
    label: "Nuovo per ogni esecuzione",
    description:
      "Crea ambiente nuovo a ogni turno e lo spegne alla fine. File del lavoro vengono conservati.",
  },
  {
    value: "per_work",
    label: "Riusa per lo stesso lavoro",
    description:
      "Riusa ambiente tra turni dello stesso lavoro, entro limiti di inattività e durata.",
  },
  {
    value: "persistent",
    label: "Persistente e riservato",
    description:
      "Riserva ambiente a singolo lavoro e responsabile. Può restare acceso dopo chiusura, entro limiti impostati; non viene condiviso con altri lavori.",
  },
];

export function OptionHelp({
  id,
  options,
  selected,
}: {
  id: string;
  options: readonly { value: string; label: string; description: string }[];
  selected: string;
}) {
  return (
    <dl id={id} className="option-help">
      {options.map((option) => (
        <div key={option.value} className={option.value === selected ? "is-selected" : undefined}>
          <dt>{option.label}</dt>
          <dd>{option.description}</dd>
        </div>
      ))}
    </dl>
  );
}
