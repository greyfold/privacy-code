// Privacy build: replaces src/features/observability/observe.ts. Crash reporting never exists,
// so Settings never shows the "Send crash reports" toggle.
export const crashReportingAvailable = false;

export async function setCrashReportsEnabled(_enabled: boolean) {}
