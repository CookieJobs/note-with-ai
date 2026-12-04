import styles from './ai.module.scss';

type StatusOption = { value: string; label: string; count?: number | null };

export default function StatusFilters({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: readonly StatusOption[];
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.statusFilters} role="group" aria-label={label}>
      {options.map(option => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
          {option.count !== undefined && <span className={styles.filterCount}>{option.count ?? '…'}</span>}
        </button>
      ))}
    </div>
  );
}
