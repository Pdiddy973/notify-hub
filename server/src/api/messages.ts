import {
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  isWebhookDestination,
  type ChannelInfo,
  type DeliveryInfo,
  type MessageDetail,
  type MessageSummary,
} from '@notify-hub/shared';
import type { Database, Delivery, MessageRow, StoredMessage } from '../db/index.js';

// Names of the bot's channels and the saved webhooks, by destination id.
const destinationNames = (db: Database, webhooks: ChannelInfo[]) =>
  new Map([...db.listChannels(), ...webhooks].map((channel) => [channel.id, channel.name]));

// How a destination is shown: #channel, or the webhook's name.
function destinationLabel(names: Map<string, string>, id: string): string {
  const name = names.get(id);
  if (isWebhookDestination(id)) return `${name ?? id} (webhook)`;
  return `#${name ?? id}`;
}

// Builds the log rows for a set of stored messages; webhooks are the saved ones, as channels.
export function summarizeMessages(
  db: Database,
  messages: MessageRow[],
  webhooks: ChannelInfo[] = [],
): MessageSummary[] {
  const sourceNames = new Map<string, string>([
    [HUB_SOURCE_ID, HUB_SOURCE_NAME],
    ...db.listSources().map((source) => [source.id, source.name] as const),
  ]);
  const names = destinationNames(db, webhooks);
  const deliveries = new Map<number, Delivery[]>();
  for (const delivery of db.listDeliveriesFor(messages.map((message) => message.id))) {
    deliveries.set(delivery.messageId, [...(deliveries.get(delivery.messageId) ?? []), delivery]);
  }

  return messages.map((message) => {
    const first = message.normalized?.[0];
    const own = deliveries.get(message.id) ?? [];
    return {
      id: message.id,
      sourceId: message.sourceId,
      sourceName: sourceNames.get(message.sourceId) ?? message.sourceId,
      receivedAt: message.receivedAt,
      status: message.status,
      ...(first ? { event: first.event, severity: first.severity, title: first.title } : {}),
      destinations: [...new Set(own.map((d) => destinationLabel(names, d.channelId)))],
      fallback: own.some((d) => d.fallback),
      hasError: Boolean(message.error) || own.some((d) => d.status === 'failed'),
    };
  });
}

export function messageDetail(
  db: Database,
  message: StoredMessage,
  webhooks: ChannelInfo[] = [],
): MessageDetail {
  const [summary] = summarizeMessages(db, [message], webhooks);
  const names = destinationNames(db, webhooks);
  const deliveries: DeliveryInfo[] = db.listDeliveries(message.id).map((delivery) => {
    const name = names.get(delivery.channelId);
    return {
      id: delivery.id,
      channelId: delivery.channelId,
      ...(name ? { channelName: name } : {}),
      ...(delivery.routeId === undefined ? {} : { routeId: delivery.routeId }),
      fallback: delivery.fallback,
      ...(delivery.content ? { content: delivery.content } : {}),
      embed: delivery.embed,
      attempt: delivery.attempt,
      ...(delivery.nextAttemptAt ? { nextAttemptAt: delivery.nextAttemptAt } : {}),
      status: delivery.status,
      ...(delivery.error ? { error: delivery.error } : {}),
      ...(delivery.discordMessageId ? { discordMessageId: delivery.discordMessageId } : {}),
      ...(delivery.sentAt ? { sentAt: delivery.sentAt } : {}),
    };
  });
  return {
    ...summary!,
    headers: message.headers,
    rawPayload: message.rawPayload,
    rawContentType: message.rawContentType,
    ...(message.normalized ? { normalized: message.normalized } : {}),
    ...(message.error ? { error: message.error } : {}),
    deliveries,
  };
}
