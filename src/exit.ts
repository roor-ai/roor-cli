/**
 * Exit codes (brief 4.7). Scripts and agents branch on these, so they
 * never change meaning:
 *
 *   0 done · 1 error · 2 usage · 3 sign-in needed · 4 not enough credits
 *   5 take failed or refused · 6 timed out while the take still runs
 */
export const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  SIGN_IN: 3,
  CREDITS: 4,
  TAKE_FAILED: 5,
  TIMED_OUT: 6,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * Every failure the CLI reports. `code` is the machine word printed in
 * `--json` mode: a tool's own code (insufficient_credits, …) or one of
 * the CLI's (usage, sign_in_needed, timed_out, take_failed, error).
 */
export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode: ExitCode,
    public readonly code: string = codeForExit(exitCode),
    /** Extra fields for --json (a tool error's structuredContent). */
    public readonly data: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "CliError";
  }
}

function codeForExit(exit: ExitCode): string {
  switch (exit) {
    case EXIT.USAGE:
      return "usage";
    case EXIT.SIGN_IN:
      return "sign_in_needed";
    case EXIT.CREDITS:
      return "insufficient_credits";
    case EXIT.TAKE_FAILED:
      return "take_failed";
    case EXIT.TIMED_OUT:
      return "timed_out";
    default:
      return "error";
  }
}

export const usage = (message: string) => new CliError(message, EXIT.USAGE);
export const signInNeeded = (
  message = "You are not signed in. Run: roor login"
) => new CliError(message, EXIT.SIGN_IN);

/** A tool refusal's code (lib/agents/toolResult.ts) → exit code. */
export function exitForToolCode(code: string): ExitCode {
  switch (code) {
    case "insufficient_credits":
    case "allowance_exhausted":
      return EXIT.CREDITS;
    case "refused_by_policy":
      return EXIT.TAKE_FAILED;
    case "invalid_params":
      return EXIT.USAGE;
    default:
      return EXIT.ERROR;
  }
}

/** A take's final status → exit code. Anything not finished is 6. */
export function exitForStatus(status: string): ExitCode {
  if (status === "completed") return EXIT.OK;
  if (status === "failed" || status === "cancelled") return EXIT.TAKE_FAILED;
  return EXIT.TIMED_OUT;
}

/** Several takes: the worst outcome wins (failed beats still running). */
export function exitForStatuses(statuses: string[]): ExitCode {
  const codes = statuses.map(exitForStatus);
  if (codes.includes(EXIT.TAKE_FAILED)) return EXIT.TAKE_FAILED;
  if (codes.includes(EXIT.TIMED_OUT)) return EXIT.TIMED_OUT;
  return EXIT.OK;
}
