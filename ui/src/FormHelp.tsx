export const lifecycleHelp = [
  {
    value: "per_execution",
    label: "New for each run",
    description:
      "Creates a new environment for every turn and shuts it down at the end. Work files are kept.",
  },
  {
    value: "per_work",
    label: "Reuse for the same Work",
    description:
      "Reuses the environment across turns of the same Work, within idle and duration limits.",
  },
  {
    value: "persistent",
    label: "Persistent and dedicated",
    description:
      "Dedicates the environment to a single Work and owner. It can stay running after the Work closes, within the configured limits; it is never shared with other Works.",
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
