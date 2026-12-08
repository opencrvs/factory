import { MastraAuthWorkos } from '@mastra/auth-workos';

/**
 * WorkOS sign-in that logs a failed code exchange.
 *
 * When the code exchange at `/auth/callback` fails, Factory sends the browser
 * back to `/auth/login` and does not log the error. WorkOS then signs the
 * person in again at once, so the browser goes round until it stops with "too
 * many redirects". This class logs the error before Factory hides it. The
 * `rawData` field of a WorkOS error can contain a pending authentication
 * token, so the log does not include it.
 *
 * Up to `@mastra/auth-workos` 1.7.0, this class also changed the `Date` values
 * of the WorkOS user to ISO strings, because the session cookie refused them.
 * Since 1.7.1, the provider and AuthKit 0.9 change them themselves, and the
 * provider calls `toISOString()` on the values. So that fix must not come back.
 */
export class PatchedMastraAuthWorkos extends MastraAuthWorkos {
  override async handleCallback(...args: Parameters<MastraAuthWorkos['handleCallback']>) {
    try {
      return await super.handleCallback(...args);
    } catch (error) {
      console.error('[auth] The WorkOS code exchange at /auth/callback failed:', describeError(error));
      throw error;
    }
  }
}

const SAFE_ERROR_FIELDS = ['name', 'message', 'status', 'code', 'error', 'errorDescription', 'requestID'];

export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };
  const fields = error as Error & Record<string, unknown>;
  return Object.fromEntries(
    SAFE_ERROR_FIELDS.map(key => [key, fields[key]]).filter(([, value]) => value !== undefined && value !== ''),
  );
}
