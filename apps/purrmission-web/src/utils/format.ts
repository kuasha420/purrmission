export interface FormatTimestampOptions {
  emptyLabel?: string;
  includeSeconds?: boolean;
}

export function formatTimestamp(
  value: string | null | undefined,
  options?: FormatTimestampOptions
): string {
  const emptyLabel = options?.emptyLabel ?? 'Never';
  if (!value) return emptyLabel;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(options?.includeSeconds ? { second: '2-digit' } : {}),
  }).format(new Date(parsed));
}
