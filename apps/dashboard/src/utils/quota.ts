export function formatQuotaAmount(value: number, quotaType: 'tokens' | 'usd'): string {
  if (quotaType === 'usd') {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    }).format(Number.isFinite(value) ? value : 0);
  }
  return value.toLocaleString();
}
