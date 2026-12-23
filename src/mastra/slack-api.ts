const SLACK_API = 'https://slack.com/api';
const SLACK_TIMEOUT_MS = 10_000;
/** A page of conversations.history or conversations.replies. */
const PAGE_SIZE = 200;
/** A thread or a week of the channel has fewer messages than this. */
const MAX_PAGES = 10;

/** One message of a Slack thread. */
export interface SlackMessage {
  ts: string;
  /** The person who wrote it. Not set for a bot. */
  user?: string;
  /** Set when a bot or an app wrote it, the Factory app too. */
  botId?: string;
  subtype?: string;
  text: string;
}

/** The calls of the Slack Web API that the Slack questions use, as the Factory app. */
export interface SlackClient {
  postMessage(input: { channel: string; text: string; threadTs?: string }): Promise<{ ts: string }>;
  /** The ts of the last reply of each thread in the channel whose parent is not older than `oldest`. */
  latestReplies(channel: string, oldest: string): Promise<Map<string, string>>;
  /** The messages of the thread after `after`, oldest first. */
  replies(channel: string, threadTs: string, after: string): Promise<SlackMessage[]>;
  /** The name that Slack shows for the person, or null. */
  userName(userId: string): Promise<string | null>;
}

interface SlackResponse {
  ok?: boolean;
  error?: string;
  ts?: string;
  messages?: Array<{ ts?: string; user?: string; bot_id?: string; subtype?: string; text?: string; latest_reply?: string }>;
  user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };
  response_metadata?: { next_cursor?: string };
}

export function createSlackClient(options: { botToken: string; fetch?: typeof fetch }): SlackClient {
  const post = options.fetch ?? fetch;
  const names = new Map<string, string | null>();

  const call = async (method: string, body: Record<string, string | boolean | undefined>, json = false): Promise<SlackResponse> => {
    const fields = Object.entries(body).filter((entry): entry is [string, string | boolean] => entry[1] !== undefined);
    const response = await post(`${SLACK_API}/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.botToken}`,
        'content-type': json ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded',
      },
      body: json ? JSON.stringify(Object.fromEntries(fields)) : new URLSearchParams(fields.map(([key, value]) => [key, String(value)])).toString(),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    // Slack answers HTTP 200 with `ok: false` for most errors, such as `not_in_channel`.
    const result = (await response.json().catch(() => ({}))) as SlackResponse;
    if (!response.ok || result.ok !== true) throw new Error(`Slack answered ${result.error ?? `HTTP ${response.status}`}`);
    return result;
  };

  const pages = async (method: string, body: Record<string, string | boolean | undefined>) => {
    const messages: NonNullable<SlackResponse['messages']> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await call(method, { ...body, limit: String(PAGE_SIZE), cursor });
      messages.push(...(result.messages ?? []));
      cursor = result.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return messages;
  };

  return {
    async postMessage({ channel, text, threadTs }) {
      const result = await call('chat.postMessage', { channel, text, thread_ts: threadTs, unfurl_links: false, unfurl_media: false }, true);
      if (!result.ts) throw new Error('Slack answered without the ts of the message');
      return { ts: result.ts };
    },

    async latestReplies(channel, oldest) {
      const latest = new Map<string, string>();
      for (const message of await pages('conversations.history', { channel, oldest, inclusive: true })) {
        if (message.ts && message.latest_reply) latest.set(message.ts, message.latest_reply);
      }
      return latest;
    },

    async replies(channel, threadTs, after) {
      const messages = await pages('conversations.replies', { channel, ts: threadTs, oldest: after, inclusive: false });
      return messages
        .filter((message): message is typeof message & { ts: string } => typeof message.ts === 'string' && compareTs(message.ts, after) > 0)
        .map(message => ({
          ts: message.ts,
          ...(message.user ? { user: message.user } : {}),
          ...(message.bot_id ? { botId: message.bot_id } : {}),
          ...(message.subtype ? { subtype: message.subtype } : {}),
          text: message.text ?? '',
        }))
        .sort((a, b) => compareTs(a.ts, b.ts));
    },

    async userName(userId) {
      if (names.has(userId)) return names.get(userId) ?? null;
      let name: string | null = null;
      try {
        const { user } = await call('users.info', { user: userId });
        name = user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || null;
      } catch (error) {
        // Without users:read, the replies show the user id.
        console.warn(`[slack-questions] Could not read the name of Slack user ${userId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      names.set(userId, name);
      return name;
    },
  };
}

/** Compares two Slack ts values, such as `1764576000.000100`, by time. */
export function compareTs(a: string, b: string): number {
  const [aSeconds = '0', aMicros = ''] = a.split('.');
  const [bSeconds = '0', bMicros = ''] = b.split('.');
  const seconds = Number(aSeconds) - Number(bSeconds);
  if (seconds !== 0) return Math.sign(seconds);
  return Math.sign(Number(aMicros.padEnd(6, '0')) - Number(bMicros.padEnd(6, '0')));
}

/** A link to a message that opens in the Slack workspace of the person. */
export function slackPermalink(channel: string, ts: string): string {
  return `https://slack.com/archives/${channel}/p${ts.replace('.', '')}`;
}

/**
 * Slack reads `<...>` as a link or a mention, such as `<!channel>`. Escaping
 * stops the agent text from adding links or notifying people.
 */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
