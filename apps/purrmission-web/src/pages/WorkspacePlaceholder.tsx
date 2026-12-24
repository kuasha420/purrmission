import { useParams } from 'react-router';
import styles from './WorkspacePlaceholder.module.css';

export interface WorkspacePlaceholderProps {
  title: string;
  description: string;
  requiredCapability: string;
}

export function WorkspacePlaceholder({
  title,
  description,
  requiredCapability,
}: WorkspacePlaceholderProps) {
  const params = useParams();
  const paramEntries = Object.entries(params).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0
  );

  return (
    <section className={styles.view}>
      <div className={styles.header}>
        <h1 tabIndex={-1} data-view-heading className={styles.heading}>
          {title}
        </h1>
        <p className={styles.summary}>{description}</p>
      </div>

      <div className={styles.surface}>
        <h2 className={styles.sectionTitle}>Route contract</h2>
        <div className={styles.detailList}>
          <p>
            Required capability: <span className={styles.monoValue}>{requiredCapability}</span>
          </p>
          {paramEntries.map(([key, value]) => (
            <p key={key}>
              Target {key}: <span className={styles.monoValue}>{value}</span>
            </p>
          ))}
        </div>
      </div>
    </section>
  );
}
