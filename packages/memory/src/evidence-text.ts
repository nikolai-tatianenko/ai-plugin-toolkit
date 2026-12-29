import type { Source } from "@ai-plugin-toolkit/core";

/**
 * Helpers that relate model-facing text back to the original bytes. Spans always
 * index the stored original (verbatim JSON for conversations), so `loom memory show`
 * can display exactly what was said.
 */

export interface MessageRange {
  index: number;
  role: string;
  /** Offsets of the message content inside the original text (inside the JSON quotes). */
  start: number;
  end: number;
  content: string;
}

interface ConversationShape {
  messages?: Array<{ role?: unknown; content?: unknown }>;
}

function isConversation(source: Source): boolean {
  return source.type === "conversation" && source.mediaType === "application/json";
}

/** Locate each message's content within the raw JSON text, in order. */
export function messageRanges(source: Source, text: string): MessageRange[] {
  if (!isConversation(source)) return [];
  let parsed: ConversationShape;
  try {
    parsed = JSON.parse(text) as ConversationShape;
  } catch {
    return [];
  }
  const ranges: MessageRange[] = [];
  let cursor = 0;
  for (const [index, message] of (parsed.messages ?? []).entries()) {
    if (typeof message.content !== "string" || typeof message.role !== "string") continue;
    const encoded = JSON.stringify(message.content);
    const at = text.indexOf(encoded, cursor);
    if (at === -1) continue; // non-canonical escaping; speaker lookup falls back to "unknown"
    ranges.push({ index: index + 1, role: message.role, start: at + 1, end: at + encoded.length - 1, content: message.content });
    cursor = at + encoded.length;
  }
  return ranges;
}

/** Text shown to the model: numbered messages for conversations, the original otherwise. */
export function renderForModel(source: Source, text: string): string {
  const ranges = messageRanges(source, text);
  if (ranges.length === 0) return text;
  return ranges.map((m) => `[#${m.index} ${m.role}] ${m.content}`).join("\n");
}

/**
 * Resolve an exact quote to a span in the original text. Tries the literal quote and,
 * for JSON conversations, its JSON-escaped form. Returns undefined when it does not occur.
 *
 * In a conversation the same words can occur in several messages. Occurrences inside
 * message content win over matches in the JSON structure; the latest one is used. When
 * they come from different speakers the attribution is `ambiguous`, and callers must not
 * treat the quote as said by any particular speaker.
 */
export function resolveQuote(source: Source, text: string, quote: string): { start: number; end: number; ambiguous?: boolean } | undefined {
  const candidates = [quote];
  if (isConversation(source)) candidates.push(JSON.stringify(quote).slice(1, -1));
  if (!isConversation(source)) {
    const at = quote.length === 0 ? -1 : text.indexOf(quote);
    return at === -1 ? undefined : { start: at, end: at + quote.length };
  }
  const occurrences: Array<{ start: number; end: number }> = [];
  for (const candidate of new Set(candidates)) {
    if (candidate.length === 0) continue;
    for (let at = text.indexOf(candidate); at !== -1; at = text.indexOf(candidate, at + 1)) {
      occurrences.push({ start: at, end: at + candidate.length });
    }
  }
  if (occurrences.length === 0) return undefined;
  const ranges = messageRanges(source, text);
  const inMessages = occurrences
    .map((o) => ({ ...o, role: ranges.find((m) => o.start >= m.start && o.end <= m.end)?.role }))
    .filter((o): o is { start: number; end: number; role: string } => o.role !== undefined)
    .sort((a, b) => a.start - b.start);
  if (inMessages.length === 0) {
    const first = occurrences.sort((a, b) => a.start - b.start)[0]!;
    return { start: first.start, end: first.end };
  }
  const latest = inMessages[inMessages.length - 1]!;
  const ambiguous = new Set(inMessages.map((o) => o.role)).size > 1;
  return { start: latest.start, end: latest.end, ...(ambiguous ? { ambiguous: true } : {}) };
}

/** Who said the text at `offset`: a conversation role, or the source type for documents and tool output. */
export function speakerAt(source: Source, text: string, offset: number): string {
  if (!isConversation(source)) return source.type;
  const range = messageRanges(source, text).find((m) => offset >= m.start && offset < m.end);
  return range?.role ?? "unknown";
}

/** Exact original text of a span, decoded from JSON escaping when it lies inside a conversation message. */
export function spanText(source: Source, text: string, span: { start: number; end: number }): string {
  const raw = text.slice(span.start, span.end);
  if (!isConversation(source)) return raw;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}
