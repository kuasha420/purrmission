import { useId } from 'react';
import type { ReactNode } from 'react';
import styles from './ResponsiveTable.module.css';

export interface ResponsiveTableColumn<T> {
  id: string;
  header: string;
  render: (row: T) => ReactNode;
  align?: 'start' | 'end';
  mono?: boolean;
}

export interface ResponsiveTableProps<T> {
  caption: string;
  hideCaption?: boolean;
  columns: readonly ResponsiveTableColumn<T>[];
  rows: readonly T[];
  getRowKey: (row: T) => string;
  emptyMessage?: string;
}

export function ResponsiveTable<T>({
  caption,
  hideCaption = false,
  columns,
  rows,
  getRowKey,
  emptyMessage = 'No records available.',
}: ResponsiveTableProps<T>) {
  const captionId = useId();
  const [firstColumn, ...remainingColumns] = columns;

  return (
    <div tabIndex={0} role="region" aria-labelledby={captionId} className={styles.wrapper}>
      <table className={styles.table}>
        <caption id={captionId} className={hideCaption ? styles.captionHidden : styles.caption}>
          {caption}
        </caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.id}
                scope="col"
                className={column.align === 'end' ? styles.alignEnd : undefined}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={Math.max(1, columns.length)} className={styles.empty}>
                {emptyMessage}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={getRowKey(row)}>
                {firstColumn ? (
                  <th scope="row" className={firstColumn.mono ? styles.monoCell : undefined}>
                    {firstColumn.render(row)}
                  </th>
                ) : null}
                {remainingColumns.map((column) => {
                  const classNames = [
                    column.align === 'end' ? styles.alignEnd : '',
                    column.mono ? styles.monoCell : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <td
                      key={column.id}
                      data-label={column.header}
                      className={classNames || undefined}
                    >
                      {column.render(row)}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
